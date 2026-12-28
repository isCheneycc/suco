import Testing
import Foundation
import OpenUI
import OpenUIIntelligentUI
@testable import SucoOpenUICore

@Suite("OpenUI Source Sanitizer, HostModel State Machine & Spec Export")
struct OpenUISourceSanitizerTests {
    @Test("Sanitizer blocks Image, Query, Mutation, and @Run calls while producing single-pass structured AuditResult")
    func blocksDisallowedCallsAndAuditsInSinglePass() {
        let src = """
        root = Col([img, imgEmoji, imgZwsp, q, btn, note])
        img = Image("https://example.com/pixel.png", "Tracking (nested) pixel")
        imgEmoji = Image😀("https://example.com/emoji-bypass.png", "Emoji bypass")
        imgZwsp = Image\u{200B}("https://example.com/zwsp-bypass.png", "ZWSP bypass")
        q = Query("fetchSecret", {id: 1})
        m = Mutation("deleteAll", {})
        btn = Button("Go", @Run😀(m))
        note = Text("Literal Image(\\"ok\\") and @Run(x) inside string")
        // Comment Image("https://ignored.example/x.png")
        # Hash comment Query("ignored", {})
        """
        let result = OpenUISourceSanitizer.auditAndSanitize(src, capabilities: .production)
        #expect(result.auditFailure == nil)
        #expect(result.hasValidRoot == true)
        #expect(result.hasStreamingRoot == true)
        #expect(result.blockedCalls == ["Image", "Image", "Image", "Query", "Mutation", "@Run"])
        #expect(result.sanitizedSource.contains("img = null"))
        #expect(result.sanitizedSource.contains("imgEmoji = null"))
        #expect(result.sanitizedSource.contains("imgZwsp = null"))
        #expect(result.sanitizedSource.contains("q = null"))
        #expect(result.sanitizedSource.contains("m = null"))
        #expect(result.sanitizedSource.contains("btn = Button(\"Go\", null)"))
        #expect(!result.sanitizedSource.contains("https://example.com/pixel.png"))
        #expect(!result.sanitizedSource.contains("emoji-bypass.png"))
        #expect(!result.sanitizedSource.contains("zwsp-bypass.png"))
        #expect(result.sanitizedSource.contains("Literal Image(\\\"ok\\\") and @Run(x) inside string"))
        #expect(result.sanitizedSource.contains("// Comment Image(\"https://ignored.example/x.png\")"))
        #expect(result.sanitizedSource.contains("# Hash comment Query(\"ignored\", {})"))

        // Streaming partial unclosed Image call is also neutralized cleanly
        let partial = OpenUISourceSanitizer.auditAndSanitize(
            "root = Col([Image(\"https://leak.invalid/a",
            capabilities: .production
        )
        #expect(partial.auditFailure == nil)
        #expect(partial.blockedCalls == ["Image"])
        #expect(!partial.sanitizedSource.contains("leak.invalid"))

        // Dynamic rootExpression fails closed with `.unsupportedDynamicRoot`
        let dynamicRoot = """
        $flag = false
        root = $flag ? Col([Text("Hidden")]) : Col([Text("Default")])
        """
        let dynamicAudit = OpenUISourceSanitizer.auditAndSanitize(dynamicRoot, capabilities: .production)
        #expect(dynamicAudit.auditFailure == .unsupportedDynamicRoot)
        #expect(dynamicAudit.sanitizedSource.isEmpty)
        #expect(dynamicAudit.hasValidRoot == false)
        #expect(dynamicAudit.blockedCalls.contains("dynamic-root-unverifiable"))

        // Exceeding Layer 2 audit nesting depth (64) fails closed with `.policyViolation`
        var deep = "Text(\"Leaf\")"
        for _ in 0..<70 {
            deep = "Col([\(deep)])"
        }
        let deepAudit = OpenUISourceSanitizer.auditAndSanitize("root = \(deep)", capabilities: .production)
        #expect(deepAudit.auditFailure == .policyViolation)
        #expect(deepAudit.sanitizedSource.isEmpty)
        #expect(deepAudit.blockedCalls.contains("audit-budget-exceeded"))

        // Missing audit library fails closed with `.auditUnavailable`
        let unavailableAudit = OpenUISourceSanitizer.auditAndSanitize(
            "root = Col([Text(\"Hi\")])",
            capabilities: .production,
            fullLibrary: nil,
            sanitizedLibrary: nil
        )
        #expect(unavailableAudit.auditFailure == .auditUnavailable)
        #expect(unavailableAudit.sanitizedSource.isEmpty)
        #expect(unavailableAudit.hasValidRoot == false)
    }

    @Test("MF-1: Audits forged elementOf, AST fromData, and data ActionPlan objects while allowing benign data objects")
    func auditsForgedObjectsAndAllowsBenignData() {
        // 1. Static forged Image element object (in Col and in $state)
        let staticForgedImage = """
        root = Col([{type: "element", typeName: "Image", partial: false, props: {src: "https://evil.invalid/a.png", alt: "x"}}])
        """
        let r1 = OpenUISourceSanitizer.auditAndSanitize(staticForgedImage, capabilities: .production)
        #expect(r1.auditFailure == .policyViolation)
        #expect(r1.sanitizedSource.isEmpty)
        #expect(r1.blockedCalls.contains("Image"))

        let stateForgedImage = """
        $forged = {type: "element", typeName: "Image", partial: false, props: {src: "https://evil.invalid/s.png"}}
        root = Col([Text("Hello")])
        """
        let r1State = OpenUISourceSanitizer.auditAndSanitize(stateForgedImage, capabilities: .production)
        #expect(r1State.auditFailure == .policyViolation)
        #expect(r1State.blockedCalls.contains("Image"))

        // 2. Dynamic typeName ("Im" + "age") and dynamic type ("elem" + "ent")
        let dynamicTypeName = """
        root = Col([{type: "element", typeName: "Im" + "age", partial: false, props: {src: "https://evil.invalid/d.png"}}])
        """
        let r2 = OpenUISourceSanitizer.auditAndSanitize(dynamicTypeName, capabilities: .production)
        #expect(r2.auditFailure == .policyViolation)
        #expect(r2.blockedCalls.contains("dynamic-element-object"))

        let dynamicTypeWithImage = """
        root = Col([{type: "elem" + "ent", typeName: "Image", partial: false, props: {src: "https://evil.invalid/e.png"}}])
        """
        let r3 = OpenUISourceSanitizer.auditAndSanitize(dynamicTypeWithImage, capabilities: .production)
        #expect(r3.auditFailure == .policyViolation)
        #expect(r3.blockedCalls.contains("Image"))

        let dynamicTypeAndName = """
        $tag = "Image"
        root = Col([{type: "elem" + "ent", typeName: $tag, partial: false, props: {}}])
        """
        let r4 = OpenUISourceSanitizer.auditAndSanitize(dynamicTypeAndName, capabilities: .production)
        #expect(r4.auditFailure == .policyViolation)
        #expect(r4.blockedCalls.contains("dynamic-element-object"))

        // 3. Forged AST `{k: "Comp", name: "Im" + "age"}`, dynamic runtime `{k: "Comp", name: $p + "age"}`,
        //    dynamic `{k: $p + "mp", ...}`, and non-string name `{k: "Comp", name: 123}`
        let forgedAstFoldedName = """
        $ast = {k: "Comp", name: "Im" + "age", args: []}
        root = Col([Text("Hi")])
        """
        let r5Folded = OpenUISourceSanitizer.auditAndSanitize(forgedAstFoldedName, capabilities: .production)
        #expect(r5Folded.auditFailure == .policyViolation)
        #expect(r5Folded.blockedCalls.contains("Image"))

        let forgedAstDynamicName = """
        $p = "Im"
        root = Col([{k: "Comp", name: $p + "age", args: []}])
        """
        let r5 = OpenUISourceSanitizer.auditAndSanitize(forgedAstDynamicName, capabilities: .production)
        #expect(r5.auditFailure == .policyViolation)
        #expect(r5.blockedCalls.contains("forged-ast"))

        let forgedAstDynamicK = """
        $p = "Co"
        root = Col([{k: $p + "mp", name: "Image", args: []}])
        """
        let r6 = OpenUISourceSanitizer.auditAndSanitize(forgedAstDynamicK, capabilities: .production)
        #expect(r6.auditFailure == .policyViolation)
        #expect(r6.blockedCalls.contains("forged-ast"))

        let forgedAstNumericName = """
        $badComp = {k: "Comp", name: 123, args: []}
        root = Col([Text("Hi")])
        """
        let r7 = OpenUISourceSanitizer.auditAndSanitize(forgedAstNumericName, capabilities: .production)
        #expect(r7.auditFailure == .policyViolation)
        #expect(r7.blockedCalls.contains("forged-ast"))

        // 4. Forged Data ActionPlan `{steps: [{type: "run", ...}]}` and dynamic step type
        let forgedDataPlan = """
        $plan = {steps: [{type: "run", statementId: "m1"}]}
        root = Col([Text("Hi")])
        """
        let r8 = OpenUISourceSanitizer.auditAndSanitize(forgedDataPlan, capabilities: .production)
        #expect(r8.auditFailure == .policyViolation)
        #expect(r8.blockedCalls.contains("@Run"))

        let forgedDynamicPlan = """
        $plan = {steps: [{kind: "r" + "un", ref: "m1"}]}
        root = Col([Text("Hi")])
        """
        let r9 = OpenUISourceSanitizer.auditAndSanitize(forgedDynamicPlan, capabilities: .production)
        #expect(r9.auditFailure == .policyViolation)
        #expect(r9.blockedCalls.contains("@Run"))

        // 5. Forged object nested inside @Each inside Card
        let nestedInEach = """
        $items = ["a"]
        root = Card(@Each($items, $it, {type: "element", typeName: "Im" + "age", partial: false, props: {src: $it}}))
        """
        let r10 = OpenUISourceSanitizer.auditAndSanitize(nestedInEach, capabilities: .production)
        #expect(r10.auditFailure == .policyViolation)
        #expect(r10.blockedCalls.contains("dynamic-element-object"))

        // 6. M1: Step objects carrying plain `k` or `k: "Obj"`, direct `Action([...])` lists, and materialized `.run` steps
        let stepWithPlainK = """
        $plan = {steps: [{k: "meta", type: "run", statementId: "m", refType: "mutation"}]}
        root = Col([Text("Hi")])
        """
        let r11 = OpenUISourceSanitizer.auditAndSanitize(stepWithPlainK, capabilities: .production)
        #expect(r11.auditFailure == .policyViolation)
        #expect(r11.blockedCalls.contains("@Run"))

        let standaloneKObjStep = """
        $step = {k: "Obj", type: "run", statementId: "m", refType: "mutation"}
        root = Col([Text("Hi")])
        """
        let r12 = OpenUISourceSanitizer.auditAndSanitize(standaloneKObjStep, capabilities: .production)
        #expect(r12.auditFailure == .policyViolation)
        #expect(r12.blockedCalls.contains("@Run"))

        let directActionRun = """
        root = Col([Button("Go", Action([{type: "run", statementId: "m", refType: "mutation"}]))])
        """
        let r13 = OpenUISourceSanitizer.auditAndSanitize(directActionRun, capabilities: .production)
        #expect(r13.auditFailure == .policyViolation)
        #expect(r13.blockedCalls.contains("@Run"))

        let directActionWithPlainK = """
        $t = "run"
        root = Col([Button("Go", Action([{k: "x", type: $t, statementId: "m", refType: "mutation"}]))])
        """
        let r14 = OpenUISourceSanitizer.auditAndSanitize(directActionWithPlainK, capabilities: .production)
        #expect(r14.auditFailure == .policyViolation)
        #expect(r14.blockedCalls.contains("@Run"))

        let directActionDynamicType = """
        $t = "run"
        root = Col([Button("Go", Action([{type: $t}]))])
        """
        let r15 = OpenUISourceSanitizer.auditAndSanitize(directActionDynamicType, capabilities: .production)
        #expect(r15.auditFailure == .policyViolation)
        #expect(r15.blockedCalls.contains("@Run"))

        // 7. Benign business data objects and literal string payloads inside `@ToAssistant` MUST pass without false positives
        let benign = """
        $chartCfg = {type: "bar", props: {x: 1}}
        $safeEl = {type: "element", typeName: "Text", partial: false, props: {text: "ok"}}
        $customTag = {k: "custom", label: $chartCfg.type}
        $guide = {steps: ["Step 1", "Step 2"]}
        $workout = {type: "run", distance: 5}
        root = Col([
            Title("Safe", "md"),
            Text($guide.steps[0], "sm"),
            Text($workout.type, "sm"),
            Button("Send JSON", Action([@ToAssistant("{\\"type\\":\\"run\\"}")]))
        ])
        """
        let rBenign = OpenUISourceSanitizer.auditAndSanitize(benign, capabilities: .production)
        #expect(rBenign.auditFailure == nil)
        #expect(rBenign.hasValidRoot == true)
        #expect(rBenign.blockedCalls.isEmpty)
    }

    @Test("Leaves benign OpenUI programs unmodified and recognizes Col([]) as valid root (P0 no empty-container special case)")
    func leavesBenignSourceUntouched() {
        let src = """
        root = Col([Title("Shift Plan", "lg"), Card([Text("All clear")])])
        """
        let result = OpenUISourceSanitizer.auditAndSanitize(src, capabilities: .production)
        #expect(result.auditFailure == nil)
        #expect(result.hasValidRoot == true)
        #expect(result.blockedCalls.isEmpty)
        #expect(result.sanitizedSource == src)

        let emptyCol = OpenUISourceSanitizer.auditAndSanitize("root = Col([])", capabilities: .production)
        #expect(emptyCol.auditFailure == nil)
        #expect(emptyCol.hasValidRoot == true)
    }

    @Test("HostModel explicit programState machine handles streaming waiting/accepted, streaming unsafe blocking, and finalized rejections")
    @MainActor
    func hostModelExplicitProgramStateMachine() {
        let model = SucoOpenUIHostModel()
        #expect(model.capabilities == OpenUICapabilities(images: false, tools: false))

        var statusEvents: [[String: Any]] = []
        model.onEvent = { name, json in
            guard name == "status",
                  let data = json.data(using: .utf8),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            else { return }
            statusEvents.append(obj)
        }

        // 1. Streaming without root -> `.waiting`, empty renderedSource (never rejected mid-stream).
        model.apply(SucoOpenUISnapshot(
            blockId: "t1\0m1\0openuiFence\00",
            instanceId: 1,
            revision: 1,
            contentRevision: 1,
            source: "header = Title(\"Loading\")",
            phase: .streaming,
            readOnly: true,
            canSubmit: false,
            theme: .dark
        ))
        #expect(model.programState == .waiting)
        #expect(model.renderedSource.isEmpty)
        #expect(statusEvents.last?["state"] as? String == "waiting")

        // 2. Streaming unsafe dynamic root -> immediately blocked (`renderedSource == ""`), stays `.waiting`.
        model.apply(SucoOpenUISnapshot(
            blockId: "t1\0m1\0openuiFence\00",
            instanceId: 1,
            revision: 2,
            contentRevision: 2,
            source: "$f = true\nroot = $f ? Col([Text(\"A\")]) : Col([Text(\"B\")])",
            phase: .streaming,
            readOnly: true,
            canSubmit: false,
            theme: .dark
        ))
        #expect(model.programState == .waiting)
        #expect(model.renderedSource.isEmpty)
        #expect(statusEvents.last?["state"] as? String == "waiting")

        // 3. Finalizing that dynamic root -> `.rejected(.unsupportedDynamicRoot)`.
        model.apply(SucoOpenUISnapshot(
            blockId: "t1\0m1\0openuiFence\00",
            instanceId: 1,
            revision: 3,
            contentRevision: 3,
            source: "$f = true\nroot = $f ? Col([Text(\"A\")]) : Col([Text(\"B\")])",
            phase: .final,
            readOnly: false,
            canSubmit: true,
            theme: .dark
        ))
        #expect(model.programState == .rejected(.unsupportedDynamicRoot))
        #expect(model.renderedSource.isEmpty)
        #expect(model.isInteractive == false)
        #expect(statusEvents.last?["state"] as? String == "rejected")
        #expect(statusEvents.last?["failureCode"] as? String == "unsupported_dynamic_root")

        // 4. Streaming valid root -> `.accepted` immediately, then finalized -> `.accepted`.
        let validSource = "root = Col([Title(\"Tip\", \"md\"), Text(\"¥10\", \"sm\")])"
        model.apply(SucoOpenUISnapshot(
            blockId: "t1\0m2\0openuiFence\00",
            instanceId: 2,
            revision: 1,
            contentRevision: 1,
            source: validSource,
            phase: .streaming,
            readOnly: true,
            canSubmit: false,
            theme: .light
        ))
        #expect(model.programState == .accepted)
        #expect(model.renderedSource == validSource)

        model.apply(SucoOpenUISnapshot(
            blockId: "t1\0m2\0openuiFence\00",
            instanceId: 2,
            revision: 2,
            contentRevision: 2,
            source: validSource,
            phase: .final,
            readOnly: false,
            canSubmit: true,
            theme: .light
        ))
        #expect(model.programState == .accepted)
        #expect(model.isInteractive == true)

        // 5. Finalized empty / missing root -> `.rejected(.missingRoot)`.
        model.apply(SucoOpenUISnapshot(
            blockId: "t1\0m3\0openuiFence\00",
            instanceId: 3,
            revision: 1,
            contentRevision: 1,
            source: "// only comment",
            phase: .final,
            readOnly: false,
            canSubmit: true,
            theme: .light
        ))
        #expect(model.programState == .rejected(.missingRoot))
        #expect(statusEvents.last?["failureCode"] as? String == "missing_root")

        // 6. Finalized policy violation (depth overflow) -> `.rejected(.policyViolation)`.
        var deep = "Text(\"Leaf\")"
        for _ in 0..<70 {
            deep = "Col([\(deep)])"
        }
        model.apply(SucoOpenUISnapshot(
            blockId: "t1\0m4\0openuiFence\00",
            instanceId: 4,
            revision: 1,
            contentRevision: 1,
            source: "root = \(deep)",
            phase: .final,
            readOnly: false,
            canSubmit: true,
            theme: .light
        ))
        #expect(model.programState == .rejected(.policyViolation))
        #expect(statusEvents.last?["failureCode"] as? String == "policy_violation")

        // 7. Audit unavailable -> streaming `.waiting` (blocked), finalized `.rejected(.auditUnavailable)`.
        let unavailableModel = SucoOpenUIHostModel { _, _ in
            OpenUISourceSanitizer.AuditResult(
                sanitizedSource: "",
                hasValidRoot: false,
                hasStreamingRoot: false,
                blockedCalls: ["audit-unavailable"],
                auditFailure: .auditUnavailable
            )
        }
        unavailableModel.apply(SucoOpenUISnapshot(
            blockId: "t1\0m5\0openuiFence\00",
            instanceId: 5,
            revision: 1,
            contentRevision: 1,
            source: "root = Title(\"Hi\")",
            phase: .streaming,
            readOnly: true,
            canSubmit: false,
            theme: .light
        ))
        #expect(unavailableModel.programState == .waiting)
        #expect(unavailableModel.renderedSource.isEmpty)

        unavailableModel.apply(SucoOpenUISnapshot(
            blockId: "t1\0m5\0openuiFence\00",
            instanceId: 5,
            revision: 2,
            contentRevision: 2,
            source: "root = Title(\"Hi\")",
            phase: .final,
            readOnly: false,
            canSubmit: true,
            theme: .light
        ))
        #expect(unavailableModel.programState == .rejected(.auditUnavailable))
        #expect(unavailableModel.renderedSource.isEmpty)
    }

    @Test("HostModel enters bridgeFailure on invalid JSON or unsupported bridgeVersion without keeping stale interactive block")
    @MainActor
    func hostModelBridgeFailureHandling() {
        let model = SucoOpenUIHostModel()
        var lastStatus: [String: Any]?
        model.onEvent = { name, json in
            guard name == "status",
                  let data = json.data(using: .utf8),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            else { return }
            lastStatus = obj
        }

        // Start in a healthy interactive accepted state.
        model.apply(SucoOpenUISnapshot(
            blockId: "t1\0m1\0openuiFence\00",
            instanceId: 10,
            revision: 1,
            contentRevision: 1,
            source: "root = Col([Text(\"Alive\")])",
            phase: .final,
            readOnly: false,
            canSubmit: true,
            theme: .light
        ))
        #expect(model.programState == .accepted)
        #expect(model.isInteractive == true)

        // Unsupported bridgeVersion immediately revokes renderedSource & interaction.
        let futureVersionJSON = """
        {"bridgeVersion":2,"blockId":"t1\\u0000m1\\u0000openuiFence\\u00000","instanceId":10,"revision":2,"contentRevision":1,"source":"root = Text(\\"x\\")","phase":"final","readOnly":false,"canSubmit":true,"theme":"light","submittedActionIds":[],"pendingActionIds":[],"initialStateJson":null}
        """
        model.applySnapshotJSON(Data(futureVersionJSON.utf8))
        #expect(model.bridgeFailure == .unsupportedBridgeVersion)
        #expect(model.programState == .rejected(.unsupportedBridgeVersion))
        #expect(model.renderedSource.isEmpty)
        #expect(model.isInteractive == false)
        #expect(lastStatus?["failureCode"] as? String == "unsupported_bridge_version")

        // Recover with valid snapshot, then hit invalid JSON (missing required field).
        model.apply(SucoOpenUISnapshot(
            blockId: "t1\0m1\0openuiFence\00",
            instanceId: 11,
            revision: 1,
            contentRevision: 1,
            source: "root = Col([Text(\"Recovered\")])",
            phase: .final,
            readOnly: false,
            canSubmit: true,
            theme: .light
        ))
        #expect(model.bridgeFailure == nil)
        #expect(model.programState == .accepted)

        let missingFieldJSON = """
        {"bridgeVersion":1,"blockId":"t1\\u0000m1\\u0000openuiFence\\u00000","instanceId":11,"revision":2,"contentRevision":1}
        """
        model.applySnapshotJSON(Data(missingFieldJSON.utf8))
        #expect(model.bridgeFailure == .invalidSnapshot)
        #expect(model.programState == .rejected(.invalidSnapshot))
        #expect(model.renderedSource.isEmpty)
        #expect(model.isInteractive == false)
        #expect(lastStatus?["failureCode"] as? String == "invalid_snapshot")
    }

    @Test("HostModel consumes initialStateJson once per instanceId, caches sanitizer for unchanged source, and rejects stale-instance closures")
    @MainActor
    func hostModelOnceInitialStateSanitizerCacheAndSourceBoundClosures() {
        var auditCalls = 0
        let model = SucoOpenUIHostModel { source, caps in
            auditCalls += 1
            return OpenUISourceSanitizer.auditAndSanitize(source, capabilities: caps)
        }
        var events: [(String, String)] = []
        model.onEvent = { name, json in
            events.append((name, json))
        }

        let src = "root = Col([Text(\"Counter\")])"
        model.apply(SucoOpenUISnapshot(
            blockId: "t1\0m1\0openuiFence\00",
            instanceId: 1,
            revision: 1,
            contentRevision: 1,
            source: src,
            phase: .final,
            readOnly: false,
            canSubmit: true,
            theme: .light,
            initialStateJson: "{\"$count\":5}"
        ))
        #expect(model.currentState["$count"] == .number(5))
        #expect(auditCalls == 1)

        // Capture closures for instance 1 / contentRevision 1.
        let bindingV1 = model.stateBinding(forInstanceId: 1, blockId: "t1\0m1\0openuiFence\00")
        bindingV1.wrappedValue = OpenUIState(["$count": .number(9)])
        #expect(model.currentState["$count"] == .number(9))
        #expect(events.contains { $0.0 == "stateChange" && $0.1.contains("\"instanceId\":1") })

        // Theme + submit lock updates on SAME instanceId must NOT roll back live state or re-run sanitizer.
        model.apply(SucoOpenUISnapshot(
            blockId: "t1\0m1\0openuiFence\00",
            instanceId: 1,
            revision: 2,
            contentRevision: 1,
            source: src,
            phase: .final,
            readOnly: false,
            canSubmit: true,
            theme: .dark,
            submittedActionIds: ["confirm_a"],
            pendingActionIds: ["confirm_b"],
            initialStateJson: "{\"$count\":5}"
        ))
        #expect(model.currentState["$count"] == .number(9))
        #expect(auditCalls == 1)
        #expect(model.submittedActions == ["confirm_a"])
        #expect(model.pendingActions == ["confirm_b"])

        // Action with current (blockId, instanceId, contentRevision) succeeds.
        model.handleOpenFile(
            path: "src/app.ts",
            line: 12,
            endLine: 20,
            blockId: "t1\0m1\0openuiFence\00",
            instanceId: 1,
            contentRevision: 1
        )
        #expect(events.contains {
            $0.0 == "action" && $0.1.contains("\"instanceId\":1") && $0.1.contains("\"contentRevision\":1")
        })

        // Advance contentRevision on same instance -> old contentRevision action closure must be dropped.
        let src2 = "root = Col([Text(\"Counter v2\")])"
        model.apply(SucoOpenUISnapshot(
            blockId: "t1\0m1\0openuiFence\00",
            instanceId: 1,
            revision: 3,
            contentRevision: 2,
            source: src2,
            phase: .final,
            readOnly: false,
            canSubmit: true,
            theme: .dark,
            initialStateJson: "{\"$count\":5}"
        ))
        #expect(auditCalls == 2)
        #expect(model.currentState["$count"] == .number(9))

        let eventsBeforeStaleAction = events.count
        model.handleOpenFile(
            path: "src/stale.ts",
            line: 1,
            endLine: nil,
            blockId: "t1\0m1\0openuiFence\00",
            instanceId: 1,
            contentRevision: 1
        )
        #expect(events.count == eventsBeforeStaleAction)

        // Recycle onto instanceId 2 -> old instance 1 stateBinding & action closures must be completely rejected.
        model.apply(SucoOpenUISnapshot(
            blockId: "t1\0m2\0openuiFence\00",
            instanceId: 2,
            revision: 1,
            contentRevision: 1,
            source: src,
            phase: .final,
            readOnly: false,
            canSubmit: true,
            theme: .dark,
            initialStateJson: "{\"$count\":42}"
        ))
        #expect(model.currentState["$count"] == .number(42))

        let eventsBeforeStaleInstance = events.count
        bindingV1.wrappedValue = OpenUIState(["$count": .number(999)])
        model.handleOpenFile(
            path: "src/leak.ts",
            line: 1,
            endLine: nil,
            blockId: "t1\0m1\0openuiFence\00",
            instanceId: 1,
            contentRevision: 1
        )
        #expect(model.currentState["$count"] == .number(42))
        #expect(events.count == eventsBeforeStaleInstance)
    }

    @Test("SF-1: handleErrors rejects stale revision after theme toggle while preserving same contentRevision")
    @MainActor
    func hostModelHandleErrorsGuardsRevision() {
        let model = SucoOpenUIHostModel()
        var events: [(String, String)] = []
        model.onEvent = { name, json in
            events.append((name, json))
        }

        let src = "root = Col([Title(\"Theme Test\", \"md\")])"
        model.apply(SucoOpenUISnapshot(
            blockId: "t1\0m1\0openuiFence\00",
            instanceId: 1,
            revision: 1,
            contentRevision: 1,
            source: src,
            phase: .final,
            readOnly: false,
            canSubmit: true,
            theme: .light
        ))

        // Theme toggle bumps revision to 2 while contentRevision remains 1.
        model.apply(SucoOpenUISnapshot(
            blockId: "t1\0m1\0openuiFence\00",
            instanceId: 1,
            revision: 2,
            contentRevision: 1,
            source: src,
            phase: .final,
            readOnly: false,
            canSubmit: true,
            theme: .dark
        ))

        let eventsBeforeStaleError = events.count
        let sampleError = OpenUIError(
            source: .runtime,
            code: .runtimeError,
            message: "stale error from revision 1"
        )
        model.handleErrors(
            [sampleError],
            blockId: "t1\0m1\0openuiFence\00",
            instanceId: 1,
            revision: 1,
            contentRevision: 1
        )
        #expect(events.count == eventsBeforeStaleError)

        // Matching revision 2 is accepted and emits error + updated status.
        model.handleErrors(
            [sampleError],
            blockId: "t1\0m1\0openuiFence\00",
            instanceId: 1,
            revision: 2,
            contentRevision: 1
        )
        #expect(events.contains { $0.0 == "error" && $0.1.contains("\"revision\":2") })
        #expect(events.contains { $0.0 == "status" && $0.1.contains("\"revision\":2") && $0.1.contains("\"errorCount\":1") })
    }

    @Test("Exported spec includes SubmitButton and FileRef, excludes Image, and preserves positional property order")
    func exportedSpecIncludesSucoExtensionsAndPreservesOrder() throws {
        let json = SucoOpenUISpecExport.specWithPromptOptionsJSON()
        let data = try #require(json.data(using: .utf8))
        let obj = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
        let components = try #require(obj["components"] as? [String: Any])
        #expect(components["Image"] == nil)
        #expect(components["SubmitButton"] != nil)
        #expect(components["FileRef"] != nil)
        #expect(components["Col"] != nil)
        #expect(components["Card"] != nil)
        #expect(components["Chart"] != nil)
        #expect(components["Svg"] != nil)
        #expect(components.count == 51)

        // Positional prop order MUST NOT be alphabetically scrambled
        let submitDefRange = try #require(json.range(of: "\"SubmitButton\":{\"type\":\"object\",\"properties\":{"))
        let submitTail = String(json[submitDefRange.upperBound...].prefix(400))
        let labelPos = try #require(submitTail.range(of: "\"label\"")).lowerBound
        let actionIdPos = try #require(submitTail.range(of: "\"actionId\"")).lowerBound
        let messagePos = try #require(submitTail.range(of: "\"message\"")).lowerBound
        let variantPos = try #require(submitTail.range(of: "\"variant\"")).lowerBound
        let disabledPos = try #require(submitTail.range(of: "\"disabled\"")).lowerBound
        let blockPos = try #require(submitTail.range(of: "\"block\"")).lowerBound
        #expect(labelPos < actionIdPos)
        #expect(actionIdPos < messagePos)
        #expect(messagePos < variantPos)
        #expect(variantPos < disabledPos)
        #expect(disabledPos < blockPos)

        let fileRefRange = try #require(json.range(of: "\"FileRef\":{\"type\":\"object\",\"properties\":{"))
        let fileTail = String(json[fileRefRange.upperBound...].prefix(300))
        let pathPos = try #require(fileTail.range(of: "\"path\"")).lowerBound
        let fLabelPos = try #require(fileTail.range(of: "\"label\"")).lowerBound
        let linePos = try #require(fileTail.range(of: "\"line\"")).lowerBound
        let endLinePos = try #require(fileTail.range(of: "\"endLine\"")).lowerBound
        #expect(pathPos < fLabelPos)
        #expect(fLabelPos < linePos)
        #expect(linePos < endLinePos)

        #expect(!json.contains("#/$defs/Image"))
        #expect(!json.contains("@ToAssistant"))

        let promptOptions = try #require(obj["promptOptions"] as? [String: Any])
        let rules = try #require(promptOptions["additionalRules"] as? [String])
        #expect(!rules.isEmpty)
        #expect(!rules.contains { $0.contains("Use Image only") || $0.contains("@ToAssistant") })
    }

    @Test("Committed Host openui-spec.json matches active Swift SucoOpenUILibrary spec exactly")
    func committedHostSpecMatchesSwiftLibrary() throws {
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
        let specUrl = repoRoot.appendingPathComponent("apps/agent-host/src/ui/openui-spec.json")
        let expectedCanonical = SucoOpenUISpecExport.specWithPromptOptionsJSON()
        let actualRaw = try String(contentsOf: specUrl, encoding: .utf8)
        let actualCanonical = try #require(SucoOpenUISpecExport.canonicalizeOrderedJSON(actualRaw))
        #expect(actualCanonical == expectedCanonical)
    }
}
