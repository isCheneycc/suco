//! Incremental Markdown parsing for a single mounted streaming reply.
use nsh_base::text_view::{
    Block, Document, MarkdownExtension, MarkdownOptions, MarkdownStream, Parser,
};
use nsh_core::prelude::*;

/// Keep the first `retain` blocks, replace the rest and all footnotes.
#[derive(Clone, Debug, JsObject)]
pub struct MarkdownUpdate {
    pub retain: u32,
    pub tail: Document,
}

/// NSH keeps the parser checkpoints. Only changed blocks cross into JS for
/// Suco's file/port transformations. No app-specific syntax is parsed here.
#[class]
pub struct ReplyMarkdown {
    stream: MarkdownStream,
    previous: Vec<Block>,
}

#[class]
impl ReplyMarkdown {
    /// Start one stream using the same Markdown extensions as the final reply.
    pub fn new(extensions: Vec<MarkdownExtension>) -> Self {
        let mut options = MarkdownOptions::default();
        options.streaming = true;
        let parser = Parser::new().options(options).extensions(extensions);
        Self {
            stream: MarkdownStream::new(parser),
            previous: Vec::new(),
        }
    }

    /// Parse the current full source and return the replacement suffix.
    pub fn update(&mut self, source: SharedString) -> MarkdownUpdate {
        let doc = self.stream.update(source);
        // The last block is sensitive to the raw end of the stream (e.g. NSH
        // repairs an open code span). Revisit it even when the AST is equal.
        let retain = self
            .previous
            .iter()
            .zip(&doc.blocks)
            .take(self.previous.len().min(doc.blocks.len()).saturating_sub(1))
            .take_while(|(a, b)| a == b)
            .count();
        let mut tail = Document::new(doc.blocks[retain..].to_vec());
        tail.footnotes = doc.footnotes;
        self.previous = doc.blocks;
        MarkdownUpdate {
            retain: retain as u32,
            tail,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn patch_matches_full_parse_through_repairs_edits_and_references() {
        let extensions = vec![MarkdownExtension::language("mermaid", "mermaid")];
        let mut options = MarkdownOptions::default();
        options.streaming = true;
        let parser = Parser::new()
            .options(options)
            .extensions(extensions.clone());
        let mut reader = ReplyMarkdown::new(extensions);
        let mut result = Document::default();
        let mut reused = false;
        for text in [
            "[ref][x]",
            "[ref][x]\n\n\u{4e2d}\n\n`file.ts",
            "[ref][x]\n\n\u{4e2d}\n\n`file.ts`",
            "[ref][x]\n\n\u{4e2d}\n\n`file.ts`\n\n[x]: ./doc.pdf",
            "[ref][x]\n\n\u{4e2d}\n\n`file.ts`\n\n[x]: ./doc.pdf\n\n```mermaid\ngraph TD",
            "shorter[^a]\n\n[^a]: a note\n",
            "",
        ] {
            let patch = reader.update(text.into());
            reused |= patch.retain > 0;
            result.blocks.truncate(patch.retain as usize);
            result.blocks.extend(patch.tail.blocks);
            result.footnotes = patch.tail.footnotes;
            assert_eq!(result, parser.markdown(text));
        }
        assert!(reused);
    }

    #[test]
    fn pending_link_keeps_only_the_code_label_until_the_destination_closes() {
        use nsh_base::text_view::Inline;
        let mut reader = ReplyMarkdown::new(vec![]);
        for suffix in ["", "]", "](", "](docs/rep", "](docs/report.html)"] {
            let doc = reader.update(format!("[`src/app.ts`{suffix}").into()).tail;
            let [Block::Paragraph { content, .. }] = doc.blocks.as_slice() else {
                panic!("expected one paragraph for {suffix:?}");
            };
            if suffix.ends_with(')') {
                assert!(
                    matches!(content.as_slice(), [Inline::Link { url, .. }] if url == "docs/report.html")
                );
            } else {
                assert!(
                    matches!(content.as_slice(), [Inline::Code { code }] if code == "src/app.ts")
                );
            }
        }
    }

    #[test]
    fn incomplete_destinations_do_not_reach_asset_resolution() {
        use nsh_base::text_view::Inline;
        let mut reader = ReplyMarkdown::new(vec![]);
        for prefix in ["[Report]", "![Report]"] {
            for suffix in ["(a.p", "(a.png", "(a.png \"title\"", "(a.png \"title\")"] {
                let doc = reader.update(format!("{prefix}{suffix}").into()).tail;
                let asset = doc.blocks.iter().any(|block| {
                    matches!(block,
                    Block::Paragraph { content, .. } if content.iter().any(|node|
                        matches!(node, Inline::Image(_) | Inline::Link { .. })))
                });
                assert_eq!(asset, suffix.ends_with(')'), "{prefix}{suffix}");
            }
        }
    }
}
