import Foundation
import Testing
@testable import OpenUI
import OpenUIIntelligentUI
import OpenUILang
@testable import SucoOpenUICore

/// Cross-language OpenUI conformance runner (Swift side).
/// Loads the exact shared JSON fixture `apps/agent-host/src/ui/conformance/openui-conformance.json`
/// and runs every `exact`, `conservative`, and `policy` case through:
/// 1. Real `OpenUISourceSanitizer.auditAndSanitize` + `SucoOpenUIHostModel` explicit program state machine;
/// 2. Real `SucoOpenUILibrary.library.storage.parser` + `Store` + `ParseResult.evaluateRoot` (zero AppKit / UI tests),
///    deriving component slot constraints directly from Swift's compiled `SucoOpenUILibrary` parameter schemas
///    and asserting exact ordered `expectedLines` equality across all `exact` cases.
@Suite("OpenUI Cross-Language Conformance Suite (Swift)")
struct OpenUIConformanceTests {
    private struct Expectation: Decodable {
        let expectRejected: Bool?
        let expectedLines: [String]?
        let expectedTexts: [String]
        let forbiddenTexts: [String]
        let expectEmpty: Bool?
    }

    private struct HostAuthExpectation: Decodable {
        let expectedAuthorizedIds: [String]
        let expectRejected: Bool
        let expectedReason: String?
    }

    private struct ConformanceCase: Decodable {
        let id: String
        let category: String
        let source: String
        let swift: Expectation
        let hostProjection: Expectation
        let hostAuth: HostAuthExpectation
    }

    private struct ConformanceSuite: Decodable {
        let version: Int
        let cases: [ConformanceCase]
    }

    private enum SlotConstraint {
        case anyNode
        case components(Set<String>, allowsScalar: Bool)
    }

    /// Compiled Swift library component slot constraints extracted directly from `SucoOpenUILibrary.library.storage.parser`.
    private static let compiledSlotConstraints: [String: [String: SlotConstraint]] = {
        let parser = SucoOpenUILibrary.library.storage.parser
        let allNames = Set(SucoOpenUILibrary.library.componentNames)
        var byComponent: [String: [String: SlotConstraint]] = [:]
        for name in allNames {
            var propMap: [String: SlotConstraint] = [:]
            for param in parser.params(ofComponent: name) {
                if let schema = param.schema, let constraint = extractSlotConstraint(schema, componentNames: allNames) {
                    propMap[param.name] = constraint
                }
            }
            byComponent[name] = propMap
        }
        return byComponent
    }()

    private static func isScalarSchemaBranch(_ schema: PropValue) -> Bool {
        guard case .object(let obj) = schema.kind, let typeField = obj["type"] else { return false }
        switch typeField.kind {
        case .string(let s):
            return s.string == "string" || s.string == "number" || s.string == "boolean"
        case .array(let arr):
            return arr.items.contains {
                if case .string(let s) = $0.kind {
                    return s.string == "string" || s.string == "number" || s.string == "boolean"
                }
                return false
            }
        default:
            return false
        }
    }

    private static func extractSlotConstraint(
        _ schema: PropValue,
        componentNames: Set<String>,
        depth: Int = 0
    ) -> SlotConstraint? {
        guard depth <= 8, case .object(let obj) = schema.kind else { return nil }
        if case .string(let ref)? = obj["$ref"]?.kind {
            if ref.string == "#/$defs/Node" {
                return .anyNode
            }
            let prefix = "#/$defs/"
            if ref.string.hasPrefix(prefix) {
                let target = String(ref.string.dropFirst(prefix.count))
                if componentNames.contains(target) {
                    return .components([target], allowsScalar: false)
                }
            }
        }
        if let items = obj["items"] {
            return extractSlotConstraint(items, componentNames: componentNames, depth: depth + 1)
        }
        let branchArr: PropArray? = {
            if case .array(let a)? = obj["anyOf"]?.kind { return a }
            if case .array(let a)? = obj["oneOf"]?.kind { return a }
            return nil
        }()
        if let branchArr {
            var allowed: Set<String> = []
            var allowsScalar = false
            for branch in branchArr.items {
                if isScalarSchemaBranch(branch) {
                    allowsScalar = true
                }
                guard let sub = extractSlotConstraint(branch, componentNames: componentNames, depth: depth + 1) else {
                    continue
                }
                switch sub {
                case .anyNode:
                    return .anyNode
                case .components(let names, let subAllowsScalar):
                    allowed.formUnion(names)
                    if subAllowsScalar { allowsScalar = true }
                }
            }
            if !allowed.isEmpty {
                return .components(allowed, allowsScalar: allowsScalar)
            }
        }
        return nil
    }

    private static func slotConstraint(component: String, prop: String) -> SlotConstraint? {
        compiledSlotConstraints[component]?[prop]
    }

    private static func loadSuite() throws -> ConformanceSuite {
        let testFile = URL(fileURLWithPath: #filePath)
        let repoRoot = testFile
            .deletingLastPathComponent() // SucoOpenUICoreTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // swift
            .deletingLastPathComponent() // suco-native
            .deletingLastPathComponent() // ext
            .deletingLastPathComponent() // client
            .deletingLastPathComponent() // apps
            .deletingLastPathComponent() // repo root
        let fixtureURL = repoRoot.appendingPathComponent("apps/agent-host/src/ui/conformance/openui-conformance.json")
        let data = try Data(contentsOf: fixtureURL)
        return try JSONDecoder().decode(ConformanceSuite.self, from: data)
    }

    /// Evaluates sanitized OpenUI Lang through the real Swift `SucoOpenUILibrary` parser and evaluator
    /// and collects initially visible text lines from the resulting evaluated `ElementNode` tree.
    private static func evaluateVisibleText(_ sanitizedSource: String) -> (root: ElementNode?, lines: [String], text: String) {
        let parsed = SucoOpenUILibrary.library.storage.parser.parse(LangText(sanitizedSource))
        var store = Store()
        _ = store.initialize(defaults: parsed.stateDeclarations, persisted: .empty)
        let ctx = EvaluationContext(state: store.snapshot, reportError: { _ in })
        guard let root = parsed.evaluateRoot(ctx) else {
            return (nil, [], "")
        }
        var chunks: [String] = []
        collectVisibleText(from: root, state: store.snapshot, into: &chunks)
        return (root, chunks, chunks.joined(separator: "\n"))
    }

    private static func stringValue(_ value: PropValue?, state: PropObject) -> String? {
        guard let value else { return nil }
        switch value.kind {
        case .null, .action, .element, .array, .object:
            return nil
        case .string(let s):
            return s.string
        case .bool(let b):
            return b ? "true" : "false"
        case .number(let n):
            guard n.isFinite else { return nil }
            if n == 0 { return "0" }
            if n.rounded() == n && abs(n) < 1e15 {
                return String(Int64(n))
            }
            return String(n)
        case .binding(let binding):
            return stringValue(state[binding.target], state: state)
        }
    }

    private static func cleanInlineText(_ raw: String) -> String {
        raw.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func pushText(_ raw: String?, into chunks: inout [String]) {
        guard let raw else { return }
        let cleaned = cleanInlineText(raw)
        if !cleaned.isEmpty {
            chunks.append(cleaned)
        }
    }

    private static func walkValue(
        _ value: PropValue?,
        state: PropObject,
        constraint: SlotConstraint? = nil,
        into chunks: inout [String]
    ) {
        guard let value else { return }
        switch value.kind {
        case .null, .action, .object:
            return
        case .bool(let b):
            if case .components(_, let allowsScalar)? = constraint, allowsScalar {
                pushText(b ? "true" : "false", into: &chunks)
            }
        case .string(let s):
            if case .components(_, let allowsScalar)? = constraint, !allowsScalar {
                return
            }
            pushText(s.string, into: &chunks)
        case .number:
            if case .components(_, let allowsScalar)? = constraint, !allowsScalar {
                return
            }
            pushText(stringValue(value, state: state), into: &chunks)
        case .binding(let binding):
            walkValue(state[binding.target], state: state, constraint: constraint, into: &chunks)
        case .array(let arr):
            for item in arr.items {
                walkValue(item, state: state, constraint: constraint, into: &chunks)
            }
        case .element(let el):
            if case .components(let allowed, _)? = constraint, !allowed.contains(el.typeName) {
                return
            }
            collectVisibleText(from: el, state: state, into: &chunks)
        }
    }

    private static func collectVisibleText(from el: ElementNode, state: PropObject, into chunks: inout [String]) {
        let props = el.props
        let childConstraint = slotConstraint(component: el.typeName, prop: "children")
        switch el.typeName {
        case "Col", "Row", "Box", "Grid", "Card", "Carousel", "Form", "Pressable", "G":
            walkValue(props["children"], state: state, constraint: childConstraint, into: &chunks)
        case "Title", "Caption", "Label", "Markdown":
            walkValue(props["text"], state: state, into: &chunks)
        case "Text":
            walkValue(props["content"] ?? props["text"], state: state, into: &chunks)
        case "Badge", "Link":
            walkValue(props["label"] ?? props["text"], state: state, into: &chunks)
        case "Quote":
            walkValue(props["text"], state: state, into: &chunks)
            walkValue(props["cite"] ?? props["author"], state: state, into: &chunks)
        case "Code":
            walkValue(props["code"], state: state, into: &chunks)
        case "Math":
            walkValue(props["expression"], state: state, into: &chunks)
        case "Svg":
            walkValue(props["label"], state: state, into: &chunks)
            walkValue(props["children"], state: state, constraint: childConstraint, into: &chunks)
        case "SvgText":
            walkValue(props["text"], state: state, into: &chunks)
        case "List":
            walkValue(
                props["items"],
                state: state,
                constraint: slotConstraint(component: "List", prop: "items"),
                into: &chunks
            )
        case "ListItem":
            walkValue(props["title"], state: state, into: &chunks)
            walkValue(props["description"], state: state, into: &chunks)
            walkValue(props["children"], state: state, constraint: childConstraint, into: &chunks)
        case "Table":
            if case .array(let cols)? = props["columns"]?.kind {
                for col in cols.items {
                    if case .object(let obj) = col.kind {
                        pushText(stringValue(obj["label"] ?? obj["key"], state: state), into: &chunks)
                    } else {
                        walkValue(col, state: state, into: &chunks)
                    }
                }
            }
            if case .array(let rows)? = props["rows"]?.kind {
                for row in rows.items {
                    if case .array(let cells) = row.kind {
                        for cell in cells.items {
                            walkValue(cell, state: state, into: &chunks)
                        }
                    } else if case .object(let obj) = row.kind {
                        for entry in obj.entries {
                            walkValue(entry.value, state: state, into: &chunks)
                        }
                    }
                }
            }
        case "Chart":
            walkValue(props["title"], state: state, into: &chunks)
            let dataArr: [PropValue]
            if case .array(let arr)? = props["data"]?.kind {
                dataArr = arr.items
            } else {
                dataArr = []
            }
            let firstRow: PropObject? = {
                guard let first = dataArr.first, case .object(let obj) = first.kind else { return nil }
                return obj
            }()
            var xKey: String? = nil
            if case .string(let s)? = props["x"]?.kind, !s.string.isEmpty {
                xKey = s.string
            } else if let firstRow {
                xKey = firstRow.entries.first(where: {
                    if case .string = $0.value.kind { return true }
                    return false
                })?.key ?? firstRow.keys.first
            }

            var explicitSeries: [String] = []
            if case .array(let seriesArr)? = props["series"]?.kind {
                for s in seriesArr.items {
                    if case .string(let str) = s.kind, !str.string.isEmpty {
                        explicitSeries.append(str.string)
                    } else if case .object(let obj) = s.kind,
                              let label = stringValue(obj["label"] ?? obj["name"], state: state)
                    {
                        explicitSeries.append(label)
                    }
                }
            }
            let resolvedSeries: [String]
            if !explicitSeries.isEmpty {
                resolvedSeries = explicitSeries
            } else if let firstRow {
                resolvedSeries = firstRow.entries.compactMap { entry in
                    guard entry.key != xKey else { return nil }
                    if case .number = entry.value.kind { return entry.key }
                    return nil
                }
            } else {
                resolvedSeries = []
            }
            for s in resolvedSeries {
                pushText(s, into: &chunks)
            }
            if let xKey {
                for row in dataArr {
                    if case .object(let obj) = row.kind {
                        pushText(stringValue(obj[xKey], state: state), into: &chunks)
                    }
                }
            }
        case "Button", "SubmitButton", "Checkbox":
            pushText(stringValue(props["label"], state: state), into: &chunks)
        case "FileRef":
            if let label = stringValue(props["label"], state: state), !label.isEmpty {
                pushText(label, into: &chunks)
            } else if let path = stringValue(props["path"], state: state), !path.isEmpty {
                let base = (path as NSString).lastPathComponent
                pushText(base.isEmpty ? path : base, into: &chunks)
            }
        case "SegmentedControl", "RadioGroup":
            pushText(stringValue(props["label"], state: state), into: &chunks)
            if case .array(let opts)? = props["options"]?.kind {
                for opt in opts.items {
                    if case .string(let str) = opt.kind {
                        pushText(str.string, into: &chunks)
                    } else if case .object(let obj) = opt.kind {
                        pushText(stringValue(obj["label"] ?? obj["value"], state: state), into: &chunks)
                    }
                }
            }
        case "Select":
            pushText(stringValue(props["label"], state: state), into: &chunks)
            let selectedVal = stringValue(props["value"], state: state)
            if let selectedVal, !selectedVal.isEmpty {
                if case .array(let opts)? = props["options"]?.kind {
                    for opt in opts.items {
                        if case .string(let str) = opt.kind, str.string == selectedVal {
                            pushText(str.string, into: &chunks)
                            break
                        } else if case .object(let obj) = opt.kind,
                                  stringValue(obj["value"], state: state) == selectedVal
                        {
                            pushText(stringValue(obj["label"] ?? obj["value"], state: state), into: &chunks)
                            break
                        }
                    }
                }
            } else {
                let placeholder = stringValue(props["placeholder"], state: state)
                pushText(placeholder ?? "Choose…", into: &chunks)
            }
        case "Input", "TextArea", "DatePicker", "Slider":
            pushText(stringValue(props["label"], state: state), into: &chunks)
        case "Popover":
            walkValue(props["trigger"], state: state, constraint: slotConstraint(component: "Popover", prop: "trigger"), into: &chunks)
        case "Flashcard":
            walkValue(props["front"], state: state, constraint: slotConstraint(component: "Flashcard", prop: "front"), into: &chunks)
        default:
            break
        }
    }

    @Test("Shared conformance fixture is valid, enforces compiled restricted slots, and requires expectedLines on exact cases")
    func fixtureSchemaIsValid() throws {
        let suite = try Self.loadSuite()
        #expect(suite.version == 1)
        #expect(suite.cases.count >= 30)
        let categories = Set(suite.cases.map(\.category))
        #expect(categories == Set(["exact", "conservative", "policy"]))

        // Verify compiled Swift library schema actually restricts Svg.children & G.children (allowsScalar=false)
        // and List.items (allowsScalar=true).
        if case .components(let svgAllowed, let svgScalar)? = Self.slotConstraint(component: "Svg", prop: "children") {
            #expect(svgAllowed.contains("SvgText"))
            #expect(!svgAllowed.contains("SubmitButton"))
            #expect(svgScalar == false)
        } else {
            Issue.record("Expected compiled Swift schema to restrict Svg.children to drawable components")
        }
        if case .components(let gAllowed, let gScalar)? = Self.slotConstraint(component: "G", prop: "children") {
            #expect(gAllowed.contains("SvgText"))
            #expect(gScalar == false)
        } else {
            Issue.record("Expected compiled Swift schema to restrict G.children to drawable components")
        }
        if case .components(let listAllowed, let listScalar)? = Self.slotConstraint(component: "List", prop: "items") {
            #expect(listAllowed == Set(["ListItem"]))
            #expect(listScalar == true)
        } else {
            Issue.record("Expected compiled Swift schema to restrict List.items to ListItem | string")
        }

        for c in suite.cases where c.category == "exact" {
            #expect(
                (c.swift.expectedLines?.isEmpty == false) && (c.hostProjection.expectedLines?.isEmpty == false),
                "[\(c.id)] exact cases must declare non-empty expectedLines for both Swift and Host"
            )
        }
    }

    @Test("Every shared conformance case matches real Swift sanitizer, HostModel state machine, and OpenUI evaluator")
    @MainActor
    func allConformanceCasesMatchSwiftRuntime() throws {
        let suite = try Self.loadSuite()
        let model = SucoOpenUIHostModel()

        for (idx, c) in suite.cases.enumerated() {
            let audit = OpenUISourceSanitizer.auditAndSanitize(c.source, capabilities: .production)
            model.apply(SucoOpenUISnapshot(
                blockId: "conformance\0case\0openuiFence\0\(idx)",
                instanceId: UInt64(idx + 1),
                revision: 1,
                contentRevision: 1,
                source: c.source,
                phase: .final,
                readOnly: false,
                canSubmit: true,
                theme: .light
            ))

            if c.swift.expectRejected == true {
                #expect(
                    audit.auditFailure != nil || !audit.hasValidRoot,
                    "[\(c.id)] expected Swift sanitizer/audit rejection"
                )
                #expect(
                    model.programState.wireName == "rejected",
                    "[\(c.id)] expected HostModel.programState == .rejected, got \(model.programState)"
                )
                #expect(model.renderedSource.isEmpty, "[\(c.id)] rejected case must have empty renderedSource")
                continue
            }

            #expect(audit.auditFailure == nil, "[\(c.id)] unexpected auditFailure: \(String(describing: audit.auditFailure))")
            #expect(audit.hasValidRoot == true, "[\(c.id)] expected valid root")
            #expect(model.programState == .accepted, "[\(c.id)] expected HostModel.programState == .accepted")
            #expect(model.renderedSource == audit.sanitizedSource)

            let evaluated = Self.evaluateVisibleText(audit.sanitizedSource)
            #expect(evaluated.root != nil, "[\(c.id)] Swift evaluateRoot returned nil")

            if let expectedLines = c.swift.expectedLines {
                #expect(
                    evaluated.lines == expectedLines,
                    "[\(c.id)] Swift exact line sequence mismatch:\nactual:   \(evaluated.lines)\nexpected: \(expectedLines)"
                )
            }

            for expected in c.swift.expectedTexts {
                #expect(
                    evaluated.text.contains(expected),
                    "[\(c.id)] expected Swift evaluated output to contain \(expected.debugDescription), got:\n\(evaluated.text)"
                )
            }
            for forbidden in c.swift.forbiddenTexts {
                #expect(
                    !evaluated.text.contains(forbidden),
                    "[\(c.id)] expected Swift evaluated output NOT to contain \(forbidden.debugDescription), got:\n\(evaluated.text)"
                )
            }

            // On `exact` cases, verify strict ordered parity with Host's expected visible lines too.
            if c.category == "exact", let hostExpectedLines = c.hostProjection.expectedLines {
                #expect(
                    evaluated.lines == hostExpectedLines,
                    "[\(c.id)] exact cross-language line parity mismatch (Swift vs Host):\nSwift: \(evaluated.lines)\nHost:  \(hostExpectedLines)"
                )
            }
        }
    }
}
