import Foundation
import OpenUI
import OpenUIIntelligentUI
import OpenUILang

/// Dual-layer security sanitizer & single-pass structural auditor for untrusted OpenUI Lang model output:
///
/// 1. **Upstream-faithful lexical rewrite**: mirrors `OpenUILang/Lexer.swift` token rules
///    (double/single-quoted strings with escapes, `#` and `//` line comments, ASCII identifiers,
///    and skipping unrecognized non-token characters like emoji/zero-width symbols identically to
///    `Lexer.swift:108`) so forbidden invocations (`Image(...)`, `Query(...)`, `Mutation(...)`,
///    `@Run(...)`) are replaced cleanly with `null` — consuming balanced argument lists (or to EOF
///    if unclosed while streaming) so raw URLs never leak as fallback text.
/// 2. **Single-pass fail-closed official `StreamParser` audit**: parses the rewritten source once via
///    `OpenUILang.Library.stream()` (`set(...)` + `finish()`), directly producing `hasValidRoot`,
///    `hasStreamingRoot`, `blockedCalls`, and structured `auditFailure` (`auditUnavailable` /
///    `policyViolation` / `unsupportedDynamicRoot`) without re-parsing to check root existence.
public enum OpenUISourceSanitizer {
    public struct AuditResult: Sendable, Equatable {
        public let sanitizedSource: String
        public let hasValidRoot: Bool
        public let hasStreamingRoot: Bool
        public let blockedCalls: [String]
        public let auditFailure: OpenUIFailureCode?

        public init(
            sanitizedSource: String,
            hasValidRoot: Bool,
            hasStreamingRoot: Bool,
            blockedCalls: [String],
            auditFailure: OpenUIFailureCode?
        ) {
            self.sanitizedSource = sanitizedSource
            self.hasValidRoot = hasValidRoot
            self.hasStreamingRoot = hasStreamingRoot
            self.blockedCalls = blockedCalls
            self.auditFailure = auditFailure
        }
    }

    /// Official upstream `OpenUILang.Library` built from the full active runtime spec (including `Image`)
    /// so Layer 2 AST auditing sees the exact same component/query/mutation parse tree as `OpenUIView`.
    private static let auditLibrary: OpenUILang.Library? = try? OpenUILang.Library(
        json: LangText(SucoOpenUILibrary.library.specJSON)
    )

    /// Secondary audit library compiled WITHOUT `Image` so any surviving `Image` call is also surfaced
    /// directly as an `.unknownComponent` parser diagnostic across streaming and finalized parses.
    private static let sanitizedAuditLibrary: OpenUILang.Library? = try? OpenUILang.Library(
        json: LangText(SucoOpenUISpecExport.specJSON(excluding: ["Image"]))
    )

    /// Performs Layer 1 lexical neutralization + Layer 2 single-pass `StreamParser` audit and returns
    /// structured root availability, blocked calls, and fail-closed `auditFailure` classification.
    public static func auditAndSanitize(
        _ source: String,
        capabilities: OpenUICapabilities = .production
    ) -> AuditResult {
        auditAndSanitize(
            source,
            capabilities: capabilities,
            fullLibrary: auditLibrary,
            sanitizedLibrary: sanitizedAuditLibrary
        )
    }

    internal static func auditAndSanitize(
        _ source: String,
        capabilities: OpenUICapabilities,
        fullLibrary: OpenUILang.Library?,
        sanitizedLibrary: OpenUILang.Library?
    ) -> AuditResult {
        guard !source.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return AuditResult(
                sanitizedSource: "",
                hasValidRoot: false,
                hasStreamingRoot: false,
                blockedCalls: [],
                auditFailure: nil
            )
        }

        let (rewritten, lexicalBlocked) = lexicalRewrite(source, capabilities: capabilities)

        guard let fullLib = fullLibrary else {
            return AuditResult(
                sanitizedSource: "",
                hasValidRoot: false,
                hasStreamingRoot: false,
                blockedCalls: lexicalBlocked + ["audit-unavailable"],
                auditFailure: .auditUnavailable
            )
        }
        if !capabilities.images && sanitizedLibrary == nil {
            return AuditResult(
                sanitizedSource: "",
                hasValidRoot: false,
                hasStreamingRoot: false,
                blockedCalls: lexicalBlocked + ["audit-unavailable"],
                auditFailure: .auditUnavailable
            )
        }

        var fullStream = fullLib.stream()
        let streamingResult = fullStream.set(LangText(rewritten))
        let finalResult = fullStream.finish()

        var policyViolations: [String] = []
        var hasDynamicRoot = false
        inspectParseResult(
            streamingResult,
            capabilities: capabilities,
            policyViolations: &policyViolations,
            hasDynamicRoot: &hasDynamicRoot
        )
        inspectParseResult(
            finalResult,
            capabilities: capabilities,
            policyViolations: &policyViolations,
            hasDynamicRoot: &hasDynamicRoot
        )

        if !capabilities.images, let sanLib = sanitizedLibrary {
            var sanStream = sanLib.stream()
            let sanStreaming = sanStream.set(LangText(rewritten))
            let sanFinal = sanStream.finish()
            for err in sanStreaming.meta.errors + sanFinal.meta.errors {
                if err.code == .unknownComponent && err.component == "Image" {
                    policyViolations.append("Image")
                }
            }
        }

        if !policyViolations.isEmpty {
            return AuditResult(
                sanitizedSource: "",
                hasValidRoot: false,
                hasStreamingRoot: false,
                blockedCalls: lexicalBlocked + policyViolations,
                auditFailure: .policyViolation
            )
        }

        if hasDynamicRoot {
            return AuditResult(
                sanitizedSource: "",
                hasValidRoot: false,
                hasStreamingRoot: false,
                blockedCalls: lexicalBlocked + ["dynamic-root-unverifiable"],
                auditFailure: .unsupportedDynamicRoot
            )
        }

        return AuditResult(
            sanitizedSource: rewritten,
            hasValidRoot: finalResult.root != nil,
            hasStreamingRoot: streamingResult.root != nil,
            blockedCalls: lexicalBlocked,
            auditFailure: nil
        )
    }

    private static func lexicalRewrite(
        _ source: String,
        capabilities: OpenUICapabilities
    ) -> (source: String, blockedCalls: [String]) {
        if capabilities.images && capabilities.tools {
            return (source, [])
        }

        let units = Array(source.utf16)
        let count = units.count
        var out: [UInt16] = []
        out.reserveCapacity(count)
        var blocked: [String] = []

        var i = 0
        var prevTokenWasDot = false

        while i < count {
            let c = units[i]

            // Spaces/tabs/CR (skipped by Lexer.swift)
            if c == 32 || c == 9 || c == 13 {
                out.append(c)
                i += 1
                continue
            }

            // Newline token
            if c == 10 {
                out.append(c)
                prevTokenWasDot = false
                i += 1
                continue
            }

            // Line comments: `#` or `//` (skipped by Lexer.swift)
            if c == 35 || (c == 47 && i + 1 < count && units[i + 1] == 47) {
                while i < count && units[i] != 10 {
                    out.append(units[i])
                    i += 1
                }
                continue
            }

            // Double-quoted string literal (matches Lexer.swift lexDoubleQuoted)
            if c == 34 {
                out.append(c)
                i += 1
                while i < count {
                    let ch = units[i]
                    out.append(ch)
                    i += 1
                    if ch == 92 && i < count {
                        out.append(units[i])
                        i += 1
                    } else if ch == 34 {
                        break
                    }
                }
                prevTokenWasDot = false
                continue
            }

            // Single-quoted string literal (matches Lexer.swift lexSingleQuoted)
            if c == 39 {
                out.append(c)
                i += 1
                while i < count {
                    let ch = units[i]
                    out.append(ch)
                    i += 1
                    if ch == 92 && i < count {
                        out.append(units[i])
                        i += 1
                    } else if ch == 39 {
                        break
                    }
                }
                prevTokenWasDot = false
                continue
            }

            // `@Run(...)` builtin action call (matches Lexer.swift `@` + alpha)
            if !capabilities.tools && c == 64 && i + 1 < count && isAlpha(units[i + 1]) {
                let nameStart = i + 1
                var end = nameStart
                while end < count && isWord(units[end]) {
                    end += 1
                }
                let name = String(decoding: units[nameStart..<end], as: UTF16.self)
                if name == "Run", let parenIdx = nextCallParenIndex(units, from: end) {
                    blocked.append("@Run")
                    out.append(contentsOf: "null".utf16)
                    i = skipBalancedParenCall(units, openParenIndex: parenIdx)
                    prevTokenWasDot = false
                    continue
                }
                out.append(contentsOf: units[i..<end])
                i = end
                prevTokenWasDot = false
                continue
            }

            // `$stateVar`
            if c == 36 && i + 1 < count && isAlpha(units[i + 1]) {
                let start = i
                i += 1
                while i < count && isWord(units[i]) {
                    i += 1
                }
                out.append(contentsOf: units[start..<i])
                prevTokenWasDot = false
                continue
            }

            // Identifier / Type name
            if isAlpha(c) {
                let start = i
                while i < count && isWord(units[i]) {
                    i += 1
                }
                let word = String(decoding: units[start..<i], as: UTF16.self)
                if !prevTokenWasDot && shouldBlockTypeCall(word, capabilities: capabilities),
                   let parenIdx = nextCallParenIndex(units, from: i)
                {
                    blocked.append(word)
                    out.append(contentsOf: "null".utf16)
                    i = skipBalancedParenCall(units, openParenIndex: parenIdx)
                } else {
                    out.append(contentsOf: units[start..<i])
                }
                prevTokenWasDot = false
                continue
            }

            // Known punctuation / operator / number starters update `prevTokenWasDot`.
            // Unrecognized characters (e.g. emoji, zero-width chars) are skipped by `Lexer.swift:108`,
            // so we preserve them verbatim without clobbering `prevTokenWasDot`.
            if isLexerTokenStarter(units, at: i) {
                prevTokenWasDot = (c == 46) // `.`
            }
            out.append(c)
            i += 1
        }

        let rewritten = blocked.isEmpty ? source : String(decoding: out, as: UTF16.self)
        return (rewritten, blocked)
    }

    private static let maxAuditDepth = 64
    private static let maxAuditVisits = 8_192

    private static func inspectParseResult(
        _ parsed: ParseResult,
        capabilities: OpenUICapabilities,
        policyViolations: inout [String],
        hasDynamicRoot: inout Bool
    ) {
        if !capabilities.tools {
            if !parsed.queryStatements.isEmpty { policyViolations.append("Query") }
            if !parsed.mutationStatements.isEmpty { policyViolations.append("Mutation") }
        }
        // Fail closed when `root` is a dynamic expression: `ParseResult.rootExpression` is an opaque
        // `ASTNode` whose non-default branches cannot be exhaustively walked via public Swift API.
        if parsed.rootExpression != nil {
            hasDynamicRoot = true
        }
        var visited = 0
        var budgetExceeded = false
        if let root = parsed.root {
            inspectElement(
                root,
                capabilities: capabilities,
                found: &policyViolations,
                visited: &visited,
                budgetExceeded: &budgetExceeded,
                depth: 0
            )
        }
        if parsed.stateDeclarations.count > 0 {
            inspectPropValue(
                PropValue(.object(parsed.stateDeclarations)),
                capabilities: capabilities,
                found: &policyViolations,
                visited: &visited,
                budgetExceeded: &budgetExceeded,
                depth: 0
            )
        }
        if budgetExceeded {
            policyViolations.append("audit-budget-exceeded")
        }
    }

    private static func inspectElement(
        _ el: ElementNode,
        capabilities: OpenUICapabilities,
        found: inout [String],
        visited: inout Int,
        budgetExceeded: inout Bool,
        depth: Int
    ) {
        guard depth <= maxAuditDepth, visited < maxAuditVisits else {
            budgetExceeded = true
            return
        }
        visited += 1
        if !capabilities.images && el.typeName == "Image" {
            found.append("Image")
        }
        if !capabilities.tools && (el.typeName == "Query" || el.typeName == "Mutation") {
            found.append(el.typeName)
        }
        for (_, value) in el.props.entries {
            inspectPropValue(
                value,
                capabilities: capabilities,
                found: &found,
                visited: &visited,
                budgetExceeded: &budgetExceeded,
                depth: depth + 1
            )
            if budgetExceeded { return }
        }
    }

    private static func inspectPropValue(
        _ value: PropValue,
        capabilities: OpenUICapabilities,
        found: inout [String],
        visited: inout Int,
        budgetExceeded: inout Bool,
        depth: Int
    ) {
        guard depth <= maxAuditDepth, visited < maxAuditVisits else {
            budgetExceeded = true
            return
        }
        visited += 1
        switch value.kind {
        case .element(let el):
            inspectElement(
                el,
                capabilities: capabilities,
                found: &found,
                visited: &visited,
                budgetExceeded: &budgetExceeded,
                depth: depth + 1
            )
        case .array(let arr):
            for item in arr.items {
                inspectPropValue(
                    item,
                    capabilities: capabilities,
                    found: &found,
                    visited: &visited,
                    budgetExceeded: &budgetExceeded,
                    depth: depth + 1
                )
                if budgetExceeded { return }
            }
        case .object(let obj):
            // Always audit every object's own materialized fields first (never skip when `k` is present),
            // then additionally unpack and audit AST `Obj` (`k == "Obj"` with valid `entries` array)
            // and inspect AST `Comp` / `RuntimeRef` nodes.
            let propMap = buildObjectEntryMap(obj)
            auditObjectShape(
                entries: propMap,
                isProgramAstObj: false,
                capabilities: capabilities,
                found: &found
            )
            if case .string(let k)? = obj["k"]?.kind {
                if k.string == "Comp" {
                    if case .string(let name)? = obj["name"]?.kind {
                        if !capabilities.images && name.string == "Image" {
                            found.append("Image")
                        }
                        if !capabilities.tools && (name.string == "Query" || name.string == "Mutation") {
                            found.append(name.string)
                        }
                        if !capabilities.tools && name.string == "Run" {
                            found.append("@Run")
                        }
                        if !capabilities.tools && name.string == "Action",
                           case .array(let args)? = obj["args"]?.kind,
                           let firstArg = args.items.first,
                           let items = extractArrayLiteralItems(firstArg)
                        {
                            auditStepListItems(items, capabilities: capabilities, found: &found)
                        }
                    } else {
                        found.append("forged-ast")
                    }
                } else if !capabilities.tools && k.string == "RuntimeRef" {
                    found.append("Query")
                } else if k.string == "Obj", let entryMap = extractAstObjEntries(obj) {
                    auditObjectShape(
                        entries: entryMap,
                        isProgramAstObj: true,
                        capabilities: capabilities,
                        found: &found
                    )
                }
            }
            for (_, v) in obj.entries {
                inspectPropValue(
                    v,
                    capabilities: capabilities,
                    found: &found,
                    visited: &visited,
                    budgetExceeded: &budgetExceeded,
                    depth: depth + 1
                )
                if budgetExceeded { return }
            }
        case .action(let plan):
            for step in plan.steps {
                switch step {
                case .run:
                    if !capabilities.tools {
                        found.append("@Run")
                    }
                case .unknown(let raw):
                    inspectPropValue(
                        raw,
                        capabilities: capabilities,
                        found: &found,
                        visited: &visited,
                        budgetExceeded: &budgetExceeded,
                        depth: depth + 1
                    )
                    if budgetExceeded { return }
                case .custom(_, let params):
                    inspectPropValue(
                        PropValue(.object(params)),
                        capabilities: capabilities,
                        found: &found,
                        visited: &visited,
                        budgetExceeded: &budgetExceeded,
                        depth: depth + 1
                    )
                    if budgetExceeded { return }
                case .continueConversation, .openURL, .set, .reset:
                    // Avoid substring scanning message/context strings (e.g. `@ToAssistant("{\"type\":\"run\"}")`).
                    break
                }
            }
        case .binding, .null, .bool, .number, .string:
            break
        }
    }

    private static func buildObjectEntryMap(_ obj: PropObject) -> [String: PropValue] {
        var map: [String: PropValue] = [:]
        map.reserveCapacity(obj.entries.count)
        for (key, val) in obj.entries {
            map[key] = val
        }
        return map
    }

    private static func staticStringLiteral(_ value: PropValue) -> String? {
        switch value.kind {
        case .string(let s):
            return s.string
        case .object(let obj):
            if case .string(let k)? = obj["k"]?.kind,
               k.string == "Str",
               case .string(let v)? = obj["v"]?.kind
            {
                return v.string
            }
            return nil
        default:
            return nil
        }
    }

    private static func extractAstObjEntries(_ obj: PropObject) -> [String: PropValue]? {
        guard case .array(let arr)? = obj["entries"]?.kind else { return nil }
        var entryMap: [String: PropValue] = [:]
        for pairVal in arr.items {
            if case .array(let pair) = pairVal.kind,
               pair.items.count >= 2,
               case .string(let keyStr) = pair.items[0].kind
            {
                entryMap[keyStr.string] = pair.items[1]
            }
        }
        return entryMap
    }

    private static func extractArrayLiteralItems(_ value: PropValue) -> [PropValue]? {
        switch value.kind {
        case .array(let arr):
            return arr.items
        case .object(let obj):
            if case .string(let k)? = obj["k"]?.kind,
               k.string == "Arr",
               case .array(let els)? = obj["els"]?.kind
            {
                return els.items
            }
            return nil
        default:
            return nil
        }
    }

    /// Returns all candidate key-value maps for a step item: its own materialized fields
    /// (never dropped when a plain `k` key is present) plus unpacked AST `Obj` entries when `k == "Obj"`.
    private static func extractObjectItemEntries(_ value: PropValue) -> [[String: PropValue]] {
        guard case .object(let obj) = value.kind else { return [] }
        var maps: [[String: PropValue]] = [buildObjectEntryMap(obj)]
        if case .string(let k)? = obj["k"]?.kind,
           k.string == "Obj",
           let astMap = extractAstObjEntries(obj)
        {
            maps.append(astMap)
        }
        return maps
    }

    /// Shared step-list auditor used by both `{ steps: [...] }` data plans and `Action([...])` calls.
    private static func auditStepListItems(
        _ items: [PropValue],
        capabilities: OpenUICapabilities,
        found: inout [String]
    ) {
        guard !capabilities.tools else { return }
        for item in items {
            for stepEntries in extractObjectItemEntries(item) {
                for key in ["type", "kind"] {
                    guard let stepKindVal = stepEntries[key] else { continue }
                    if let staticKind = staticStringLiteral(stepKindVal) {
                        if staticKind == "run" {
                            found.append("@Run")
                        }
                    } else {
                        found.append("@Run")
                    }
                }
            }
        }
    }

    /// Audits materialized `PropObject`s and unevaluated program AST `Obj` literals against upstream
    /// `elementOf()` (`SchemaValidation.swift`), `ASTNode.fromData()` (`AST.swift`), and data
    /// `ActionPlan` / `flattenPlans` / `stepFromData` (`Evaluator.swift`, `EvaluateProp.swift`) paths.
    private static func auditObjectShape(
        entries: [String: PropValue],
        isProgramAstObj: Bool,
        capabilities: OpenUICapabilities,
        found: inout [String]
    ) {
        // 1. Forged Element (`elementOf` promotion)
        if let typeVal = entries["type"],
           entries["typeName"] != nil || entries["props"] != nil || entries["partial"] != nil
        {
            let staticType = staticStringLiteral(typeVal)
            if staticType == nil || staticType == "element" {
                if let typeNameVal = entries["typeName"],
                   let staticName = staticStringLiteral(typeNameVal)
                {
                    if !capabilities.images && staticName == "Image" {
                        found.append("Image")
                    }
                    if !capabilities.tools && (staticName == "Query" || staticName == "Mutation") {
                        found.append(staticName)
                    }
                } else {
                    found.append("dynamic-element-object")
                }
            }
        }

        // 2. Forged AST (`fromData` inside unevaluated program `Obj` or materialized `PropObject` with dynamic `k`).
        // Distinguish real AST-shaped payload objects (carrying keys like `name`, `args`, `refType`, etc.) from
        // ordinary data rows that happen to use `k` as a short key name (e.g. `{k: @Random(1, 5), t: "label"}`).
        if let kVal = entries["k"] {
            let staticK = staticStringLiteral(kVal)
            let hasAstPayloadKey =
                entries["name"] != nil ||
                entries["args"] != nil ||
                entries["mappedProps"] != nil ||
                entries["refType"] != nil ||
                entries["entries"] != nil ||
                entries["els"] != nil ||
                entries["left"] != nil ||
                entries["right"] != nil ||
                entries["cond"] != nil ||
                entries["operand"] != nil ||
                entries["obj"] != nil ||
                entries["target"] != nil ||
                entries["n"] != nil
            if isProgramAstObj {
                if staticK == "Comp" || staticK == "RuntimeRef" {
                    found.append("forged-ast")
                } else if staticK == nil && hasAstPayloadKey {
                    found.append("forged-ast")
                }
            } else if staticK == nil,
                      hasAstPayloadKey,
                      case .object(let inner) = kVal.kind,
                      inner["k"] != nil
            {
                found.append("forged-ast")
            }
        }

        // 3. Forged Data ActionPlan (`{ steps: [...] }`)
        if !capabilities.tools,
           let stepsVal = entries["steps"],
           let items = extractArrayLiteralItems(stepsVal)
        {
            auditStepListItems(items, capabilities: capabilities, found: &found)
        }

        // 4. Standalone forged `.run` step object (`flattenPlans` / `stepFromData` in `Evaluator.swift`):
        // Upstream requires `type == "run"` with string `statementId` and `refType` (`"query" | "mutation"`).
        // Suco intentionally tightens this to also cover `kind` and either identifier key alone, while
        // keeping benign data objects such as `{type: "run", distance: 5}` allowed.
        if !capabilities.tools,
           entries["statementId"] != nil || entries["refType"] != nil
        {
            for key in ["type", "kind"] {
                guard let stepKindVal = entries[key] else { continue }
                if let staticKind = staticStringLiteral(stepKindVal) {
                    if staticKind == "run" {
                        found.append("@Run")
                    }
                } else {
                    found.append("@Run")
                }
            }
        }
    }

    private static func shouldBlockTypeCall(_ word: String, capabilities: OpenUICapabilities) -> Bool {
        if !capabilities.images && word == "Image" {
            return true
        }
        if !capabilities.tools && (word == "Query" || word == "Mutation") {
            return true
        }
        return false
    }

    /// True when `units[index]` starts a real token in upstream `OpenUILang/Lexer.swift`.
    /// Any other UTF-16 unit (e.g. emoji, zero-width space, stray symbol) is skipped by `Lexer.swift:108`.
    private static func isLexerTokenStarter(_ units: [UInt16], at index: Int) -> Bool {
        let c = units[index]
        switch c {
        case 10, 40, 41, 91, 93, 123, 125, 44, 58, 61, 33, 62, 60, 38, 124, 46, 63, 43, 42, 47, 37, 34, 39, 45:
            return true
        default:
            break
        }
        if c >= 48 && c <= 57 { return true } // digit
        if isAlpha(c) { return true }
        if (c == 36 || c == 64) && index + 1 < units.count && isAlpha(units[index + 1]) { return true }
        return false
    }

    /// Mirrors `OpenUILang/Lexer.swift`: skips spaces/tabs/CR, line comments (`#` and `//`), newlines,
    /// and any unrecognized characters that `Lexer.swift:108` skips, returning the index of `(` if
    /// the very next real token is `.lParen`.
    private static func nextCallParenIndex(_ units: [UInt16], from index: Int) -> Int? {
        var j = index
        let count = units.count
        while j < count {
            let c = units[j]
            if c == 32 || c == 9 || c == 13 || c == 10 {
                j += 1
                continue
            }
            if c == 35 || (c == 47 && j + 1 < count && units[j + 1] == 47) {
                while j < count && units[j] != 10 {
                    j += 1
                }
                continue
            }
            if c == 40 {
                return j // `(`
            }
            if isLexerTokenStarter(units, at: j) {
                return nil
            }
            // Unknown character skipped by `OpenUILang/Lexer.swift:108` (e.g., emoji, ZWSP).
            j += 1
        }
        return nil
    }

    /// Consumes a parenthesized call argument list starting at `openParenIndex`, honoring nested
    /// `()`, `[]`, `{}`, quoted strings with escapes, and line comments. Stops at EOF on unclosed streaming calls.
    private static func skipBalancedParenCall(_ units: [UInt16], openParenIndex: Int) -> Int {
        let count = units.count
        var i = openParenIndex + 1
        var depth = 1
        while i < count && depth > 0 {
            let c = units[i]
            if c == 34 || c == 39 {
                let quote = c
                i += 1
                while i < count {
                    let ch = units[i]
                    i += 1
                    if ch == 92 && i < count {
                        i += 1
                    } else if ch == quote {
                        break
                    }
                }
                continue
            }
            if c == 35 || (c == 47 && i + 1 < count && units[i + 1] == 47) {
                while i < count && units[i] != 10 {
                    i += 1
                }
                continue
            }
            if c == 40 {
                depth += 1
            } else if c == 41 {
                depth -= 1
            }
            i += 1
        }
        return i
    }

    private static func isAlpha(_ c: UInt16) -> Bool {
        (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95
    }

    private static func isWord(_ c: UInt16) -> Bool {
        isAlpha(c) || (c >= 48 && c <= 57)
    }
}

// MARK: - Order-Preserving JSON AST (preserves Swift positional schema property order)

private indirect enum OrderedJSON {
    case object([(String, OrderedJSON)])
    case array([OrderedJSON])
    case string(String)
    case number(String)
    case bool(Bool)
    case null

    static func parse(_ text: String) -> OrderedJSON? {
        var parser = OrderedJSONParser(Array(text.utf8))
        guard let value = parser.parseValue() else { return nil }
        parser.skipWS()
        return parser.isAtEnd ? value : nil
    }

    func serialize() -> String {
        var out = ""
        write(into: &out)
        return out
    }

    private func write(into out: inout String) {
        switch self {
        case .null:
            out.append("null")
        case .bool(let b):
            out.append(b ? "true" : "false")
        case .number(let n):
            out.append(n)
        case .string(let s):
            Self.writeEscapedString(s, into: &out)
        case .array(let items):
            out.append("[")
            for (idx, item) in items.enumerated() {
                if idx > 0 { out.append(",") }
                item.write(into: &out)
            }
            out.append("]")
        case .object(let entries):
            out.append("{")
            for (idx, (k, v)) in entries.enumerated() {
                if idx > 0 { out.append(",") }
                Self.writeEscapedString(k, into: &out)
                out.append(":")
                v.write(into: &out)
            }
            out.append("}")
        }
    }

    private static func writeEscapedString(_ s: String, into out: inout String) {
        out.append("\"")
        for scalar in s.unicodeScalars {
            switch scalar.value {
            case 0x22: out.append("\\\"")
            case 0x5C: out.append("\\\\")
            case 0x08: out.append("\\b")
            case 0x0C: out.append("\\f")
            case 0x0A: out.append("\\n")
            case 0x0D: out.append("\\r")
            case 0x09: out.append("\\t")
            case 0x00..<0x20:
                out.append(String(format: "\\u%04x", scalar.value))
            default:
                out.unicodeScalars.append(scalar)
            }
        }
        out.append("\"")
    }
}

private struct OrderedJSONParser {
    let bytes: [UInt8]
    var idx: Int = 0

    init(_ bytes: [UInt8]) {
        self.bytes = bytes
    }

    var isAtEnd: Bool { idx >= bytes.count }

    mutating func skipWS() {
        while idx < bytes.count {
            let b = bytes[idx]
            if b == 32 || b == 9 || b == 10 || b == 13 {
                idx += 1
            } else {
                break
            }
        }
    }

    mutating func parseValue() -> OrderedJSON? {
        skipWS()
        guard idx < bytes.count else { return nil }
        switch bytes[idx] {
        case 0x7B: return parseObject()
        case 0x5B: return parseArray()
        case 0x22: return parseString().map(OrderedJSON.string)
        case 0x74: return consumeLiteral("true") ? .bool(true) : nil
        case 0x66: return consumeLiteral("false") ? .bool(false) : nil
        case 0x6E: return consumeLiteral("null") ? .null : nil
        default: return parseNumber()
        }
    }

    mutating func parseObject() -> OrderedJSON? {
        idx += 1 // '{'
        skipWS()
        var entries: [(String, OrderedJSON)] = []
        if idx < bytes.count && bytes[idx] == 0x7D {
            idx += 1
            return .object(entries)
        }
        while idx < bytes.count {
            skipWS()
            guard let key = parseString() else { return nil }
            skipWS()
            guard idx < bytes.count && bytes[idx] == 0x3A else { return nil }
            idx += 1
            guard let val = parseValue() else { return nil }
            entries.append((key, val))
            skipWS()
            guard idx < bytes.count else { return nil }
            if bytes[idx] == 0x2C {
                idx += 1
                continue
            }
            if bytes[idx] == 0x7D {
                idx += 1
                return .object(entries)
            }
            return nil
        }
        return nil
    }

    mutating func parseArray() -> OrderedJSON? {
        idx += 1 // '['
        skipWS()
        var items: [OrderedJSON] = []
        if idx < bytes.count && bytes[idx] == 0x5D {
            idx += 1
            return .array(items)
        }
        while idx < bytes.count {
            guard let val = parseValue() else { return nil }
            items.append(val)
            skipWS()
            guard idx < bytes.count else { return nil }
            if bytes[idx] == 0x2C {
                idx += 1
                continue
            }
            if bytes[idx] == 0x5D {
                idx += 1
                return .array(items)
            }
            return nil
        }
        return nil
    }

    mutating func parseString() -> String? {
        guard idx < bytes.count && bytes[idx] == 0x22 else { return nil }
        let start = idx
        idx += 1
        while idx < bytes.count {
            let b = bytes[idx]
            if b == 0x5C {
                idx += 2
            } else if b == 0x22 {
                idx += 1
                let slice = Data(bytes[start..<idx])
                return try? JSONDecoder().decode(String.self, from: slice)
            } else {
                idx += 1
            }
        }
        return nil
    }

    mutating func parseNumber() -> OrderedJSON? {
        let start = idx
        if idx < bytes.count && bytes[idx] == 0x2D { idx += 1 }
        while idx < bytes.count && bytes[idx] >= 0x30 && bytes[idx] <= 0x39 { idx += 1 }
        if idx < bytes.count && bytes[idx] == 0x2E {
            idx += 1
            while idx < bytes.count && bytes[idx] >= 0x30 && bytes[idx] <= 0x39 { idx += 1 }
        }
        if idx < bytes.count && (bytes[idx] == 0x65 || bytes[idx] == 0x45) {
            idx += 1
            if idx < bytes.count && (bytes[idx] == 0x2B || bytes[idx] == 0x2D) { idx += 1 }
            while idx < bytes.count && bytes[idx] >= 0x30 && bytes[idx] <= 0x39 { idx += 1 }
        }
        guard idx > start else { return nil }
        return .number(String(decoding: bytes[start..<idx], as: UTF8.self))
    }

    mutating func consumeLiteral(_ lit: String) -> Bool {
        let target = Array(lit.utf8)
        guard idx + target.count <= bytes.count else { return false }
        for offset in 0..<target.count {
            if bytes[idx + offset] != target[offset] { return false }
        }
        idx += target.count
        return true
    }
}

/// Exports the active Suco extended OpenUI library spec JSON with excluded components (e.g. `Image`)
/// and conflicting upstream notes filtered out while strictly preserving positional schema property order.
public enum SucoOpenUISpecExport {
    public static let defaultExcludedComponents: Set<String> = ["Image"]

    public static func specJSON(excluding excluded: Set<String> = defaultExcludedComponents) -> String {
        let raw = SucoOpenUILibrary.library.specJSON
        guard let parsed = OrderedJSON.parse(raw) else { return raw }
        let filtered = filterSpec(parsed, excluding: excluded)
        return filtered.serialize()
    }

    /// Re-serializes JSON while preserving exact object key insertion order (for whitespace-insensitive parity tests).
    public static func canonicalizeOrderedJSON(_ text: String) -> String? {
        OrderedJSON.parse(text)?.serialize()
    }

    /// Exports the filtered library spec plus Suco-filtered `promptOptions` (compatible with
    /// `@openuidev/lang-core`'s `generateSystemPrompt`). Preserves exact positional prop order!
    public static func specWithPromptOptionsJSON(excluding excluded: Set<String> = defaultExcludedComponents) -> String {
        let raw = SucoOpenUILibrary.library.specJSON
        guard let parsed = OrderedJSON.parse(raw),
              case .object(var entries) = filterSpec(parsed, excluding: excluded)
        else {
            return raw
        }
        let filteredPromptOptions = buildSucoPromptOptionsJSON()
        entries.removeAll { $0.0 == "promptOptions" }
        entries.append(("promptOptions", filteredPromptOptions))
        return OrderedJSON.object(entries).serialize()
    }

    private static let descriptionOverrides: [String: String] = [
        "Button": "icon is a lucide name. Provide a local action (@Set, @Reset, or @OpenUrl); use SubmitButton to send a reply to the assistant.",
        "Form": "Groups fields; validates every field's rules before an enclosed SubmitButton sends its reply.",
    ]

    private static func filterSpec(_ root: OrderedJSON, excluding excluded: Set<String>) -> OrderedJSON {
        guard case .object(let topEntries) = root else { return root }
        let blockedRefs = Set(excluded.map { "#/$defs/\($0)" })

        let nextEntries: [(String, OrderedJSON)] = topEntries.map { key, value in
            switch key {
            case "components":
                guard case .object(let comps) = value else { return (key, value) }
                let filtered = comps
                    .filter { !excluded.contains($0.0) }
                    .map { name, def -> (String, OrderedJSON) in
                        guard let overrideDesc = descriptionOverrides[name],
                              case .object(let defFields) = def
                        else {
                            return (name, def)
                        }
                        let updated = defFields.map { fk, fv -> (String, OrderedJSON) in
                            fk == "description" ? (fk, .string(overrideDesc)) : (fk, fv)
                        }
                        return (name, .object(updated))
                    }
                return (key, .object(filtered))
            case "schema":
                return (key, filterSchema(value, excluding: excluded, blockedRefs: blockedRefs, isRootSchema: true))
            case "componentGroups":
                guard case .array(let groups) = value else { return (key, value) }
                let mapped: [OrderedJSON] = groups.map { group in
                    guard case .object(let fields) = group else { return group }
                    let groupName = fields.first { $0.0 == "name" }.flatMap {
                        if case .string(let s) = $0.1 { return s }
                        return nil
                    }
                    let nextFields: [(String, OrderedJSON)] = fields.map { fKey, fVal in
                        if fKey == "components", case .array(let arr) = fVal {
                            let kept = arr.filter { item in
                                if case .string(let name) = item { return !excluded.contains(name) }
                                return true
                            }
                            return (fKey, .array(kept))
                        }
                        if fKey == "notes", groupName == "Inputs", case .array(let arr) = fVal {
                            // Replace upstream's @ToAssistant auto-submit note with Suco's SubmitButton contract.
                            let kept = arr.compactMap { item -> OrderedJSON? in
                                guard case .string(let note) = item else { return item }
                                if note.contains("@ToAssistant") {
                                    return .string(
                                        "- Every input either changes something shown on the page, or sits in a Form whose SubmitButton sends a visible first-person reply constructed in its message argument. No dead inputs."
                                    )
                                }
                                return item
                            }
                            return (fKey, .array(kept))
                        }
                        return (fKey, fVal)
                    }
                    return .object(nextFields)
                }
                return (key, .array(mapped))
            default:
                return (key, value)
            }
        }
        return .object(nextEntries)
    }

    private static func filterSchema(
        _ node: OrderedJSON,
        excluding excluded: Set<String>,
        blockedRefs: Set<String>,
        isRootSchema: Bool = false
    ) -> OrderedJSON {
        switch node {
        case .object(let entries):
            let mapped: [(String, OrderedJSON)] = entries.map { key, value in
                if isRootSchema && key == "properties", case .object(let props) = value {
                    let kept = props
                        .filter { !excluded.contains($0.0) }
                        .map { ($0.0, filterSchema($0.1, excluding: excluded, blockedRefs: blockedRefs)) }
                    return (key, .object(kept))
                }
                if isRootSchema && key == "required", case .array(let reqs) = value {
                    let kept = reqs.filter { item in
                        if case .string(let name) = item { return !excluded.contains(name) }
                        return true
                    }
                    return (key, .array(kept))
                }
                if key == "$defs", case .object(let defs) = value {
                    let kept = defs
                        .filter { !excluded.contains($0.0) }
                        .map { defName, defVal -> (String, OrderedJSON) in
                            var cleaned = filterSchema(defVal, excluding: excluded, blockedRefs: blockedRefs)
                            if let overrideDesc = descriptionOverrides[defName],
                               case .object(let defFields) = cleaned
                            {
                                cleaned = .object(defFields.map { fk, fv in
                                    fk == "description" ? (fk, .string(overrideDesc)) : (fk, fv)
                                })
                            }
                            return (defName, cleaned)
                        }
                    return (key, .object(kept))
                }
                if (key == "anyOf" || key == "oneOf"), case .array(let branches) = value {
                    let kept = branches.filter { branch in
                        guard case .object(let bFields) = branch,
                              bFields.count == 1,
                              bFields[0].0 == "$ref",
                              case .string(let ref) = bFields[0].1
                        else { return true }
                        return !blockedRefs.contains(ref)
                    }.map { filterSchema($0, excluding: excluded, blockedRefs: blockedRefs) }
                    return (key, .array(kept))
                }
                return (key, filterSchema(value, excluding: excluded, blockedRefs: blockedRefs))
            }
            return .object(mapped)
        case .array(let items):
            return .array(items.map { filterSchema($0, excluding: excluded, blockedRefs: blockedRefs) })
        default:
            return node
        }
    }

    private static func buildSucoPromptOptionsJSON() -> OrderedJSON {
        let upstream = IntelligentUI.promptOptions
        let filteredRules: [OrderedJSON] = upstream.additionalRules.compactMap { rule in
            // Drop upstream Image/photo-only rules and @ToAssistant auto-submit rules (replaced by Suco policy).
            if rule.contains("Use Image only with a URL") { return nil }
            if rule.contains("A photo beside text is a media row") { return nil }
            if rule.contains("Use @ToAssistant only for") { return nil }
            if rule.contains("To change a page from an earlier answer") { return nil }
            let cleaned = rule.replacingOccurrences(of: " and the same Image aspect ratio", with: "")
            return .string(cleaned)
        }
        let filteredExamples: [OrderedJSON] = upstream.examples.map { example in
            // Rewrite upstream Example 2's Button + @ToAssistant to Suco's SubmitButton contract.
            let rewritten = example.replacingOccurrences(
                of: #"Button("Plan my trip", @ToAssistant("Tailor my Lisbon trip"))"#,
                with: #"SubmitButton("Plan my trip", "plan_lisbon_trip", "Tailor my Lisbon trip (" + $pace + " pace)")"#
            )
            return .string(rewritten)
        }
        return .object([
            ("additionalRules", .array(filteredRules)),
            ("examples", .array(filteredExamples)),
            ("bindings", .bool(true)),
        ])
    }
}
