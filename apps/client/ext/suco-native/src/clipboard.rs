//! Publish one item containing the encoded original and, when practical, a TIFF fallback.
use nsh_core::prelude::*;

/// Copies original images to the system clipboard.
#[module]
pub struct ImageClipboard;

#[module]
impl ImageClipboard {
    /// Start a copy and snapshot the pasteboard count without reading its contents.
    pub fn begin() -> Result<u32, String> {
        #[cfg(target_os = "macos")]
        return Ok(mac::begin(&objc2_app_kit::NSPasteboard::generalPasteboard()));
        #[cfg(not(target_os = "macos"))]
        Err("unsupported platform".into())
    }

    /// Cancel a pending copy without disturbing a later one.
    pub fn cancel(generation: u32) {
        #[cfg(target_os = "macos")]
        mac::cancel(generation);
        #[cfg(not(target_os = "macos"))]
        let _ = generation;
    }

    /// False means another copy won or the caller cancelled before publication.
    pub async fn write(bytes: Vec<u8>, generation: u32) -> Result<bool, String> {
        #[cfg(target_os = "macos")]
        return blocking(move || {
            objc2::rc::autoreleasepool(|_| {
                mac::publish(
                    &objc2_app_kit::NSPasteboard::generalPasteboard(),
                    &bytes,
                    generation,
                )
            })
        })
        .await
        .map_err(|e| e.to_string())?;
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (bytes, generation);
            Err("unsupported platform".into())
        }
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use imagesize::{ImageType, blob_size, image_type};
    use objc2::runtime::ProtocolObject;
    use objc2_app_kit::{NSBitmapImageRep, NSPasteboard, NSPasteboardItem};
    use objc2_foundation::{NSArray, NSData, NSString};
    use std::sync::Mutex;

    // Serialize the start and cancellation with the entire check/clear/write sequence.
    // Image decoding and TIFF conversion stay outside the critical section.
    struct Request {
        generation: u32,
        change_count: Option<isize>,
    }

    static REQUEST: Mutex<Request> = Mutex::new(Request {
        generation: 0,
        change_count: None,
    });

    pub(super) fn begin(board: &NSPasteboard) -> u32 {
        let mut request = REQUEST.lock().unwrap_or_else(|err| err.into_inner());
        request.generation = request.generation.wrapping_add(1);
        request.change_count = Some(board.changeCount());
        request.generation
    }

    pub(super) fn cancel(generation: u32) {
        let mut request = REQUEST.lock().unwrap_or_else(|err| err.into_inner());
        if request.generation == generation {
            request.change_count = None;
        }
    }

    fn format(bytes: &[u8]) -> Result<&'static str, String> {
        match image_type(bytes) {
            Ok(ImageType::Png) => Ok("public.png"),
            Ok(ImageType::Jpeg) => Ok("public.jpeg"),
            Ok(ImageType::Gif) => Ok("com.compuserve.gif"),
            Ok(ImageType::Webp) => Ok("org.webmproject.webp"),
            _ => Err("unsupported image format".into()),
        }
    }

    pub(super) fn publish(
        board: &NSPasteboard,
        bytes: &[u8],
        generation: u32,
    ) -> Result<bool, String> {
        let kind = format(bytes)?;
        let size = blob_size(bytes).map_err(|e| e.to_string())?;
        if size.width == 0 || size.height == 0 {
            return Err("empty image".into());
        }
        let data = NSData::with_bytes(bytes);
        let item = NSPasteboardItem::new();
        if !item.setData_forType(&data, &NSString::from_str(kind)) {
            return Err("NSPasteboardItem.setData failed".into());
        }
        // Bound the optional uncompressed representation. The original is never resampled.
        if size.width.saturating_mul(size.height) <= 16_777_216
            && let Some(tiff) =
                NSBitmapImageRep::imageRepWithData(&data).and_then(|rep| rep.TIFFRepresentation())
        {
            item.setData_forType(&tiff, &NSString::from_str("public.tiff"));
        }
        let items = NSArray::from_slice(&[ProtocolObject::from_ref(&*item)]);
        let mut request = REQUEST.lock().unwrap_or_else(|err| err.into_inner());
        if request.generation != generation
            || request.change_count.take() != Some(board.changeCount())
        {
            return Ok(false);
        }
        board.clearContents();
        if !board.writeObjects(&items) {
            return Err("NSPasteboard.writeObjects failed".into());
        }
        Ok(true)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        const PNG: &[u8] = &[
            137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1,
            8, 4, 0, 0, 0, 181, 28, 12, 2, 0, 0, 0, 11, 73, 68, 65, 84, 120, 218, 99, 100, 248, 15,
            0, 1, 5, 1, 1, 39, 24, 227, 102, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
        ];

        #[test]
        fn copies_original_with_fallback_and_leaves_a_newer_copy_alone() {
            objc2::rc::autoreleasepool(|_| {
                let board = NSPasteboard::pasteboardWithUniqueName();
                let first = begin(&board);
                let second = begin(&board);
                cancel(first);
                assert!(!publish(&board, PNG, first).unwrap());
                assert!(publish(&board, PNG, second).unwrap());
                let encoded = board
                    .dataForType(&NSString::from_str("public.png"))
                    .unwrap();
                assert_eq!(encoded.to_vec(), PNG);
                assert!(
                    board
                        .dataForType(&NSString::from_str("public.tiff"))
                        .is_some()
                );
                let cancelled = begin(&board);
                cancel(cancelled);
                let now = board.changeCount();
                assert!(!publish(&board, PNG, cancelled).unwrap());
                assert!(publish(&board, b"not an image", begin(&board)).is_err());
                assert_eq!(board.changeCount(), now);

                let stale = begin(&board);
                board.clearContents();
                assert!(!publish(&board, PNG, stale).unwrap());
                assert!(
                    board
                        .dataForType(&NSString::from_str("public.png"))
                        .is_none()
                );
            });
        }
    }
}
