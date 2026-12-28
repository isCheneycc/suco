import Foundation
import Observation
import OpenUI
import OpenUIIntelligentUI
import SwiftUI

/// Platform-agnostic main-actor state, security, and explicit program lifecycle controller for one
/// hosted OpenUI block. Strictly decoupled from platform layout/height measurement (DIP): shared
/// between macOS (`SucoOpenUIMacOS`) and future iOS hosting layers.
@MainActor
@Observable
public final class SucoOpenUIHostModel {
    /// Fixed production capability policy: external images and tool/query/mutation execution cannot be enabled by props.
    public let capabilities: OpenUICapabilities = .production

    public private(set) var blockId: String = ""
    public private(set) var instanceId: UInt64 = 0
    public private(set) var revision: UInt64 = 0
    public private(set) var contentRevision: UInt64 = 0
    public private(set) var rawSource: String = ""
    /// Source actually handed to `OpenUIView` (empty while `.waiting` or `.rejected`).
    public private(set) var renderedSource: String = ""
    public private(set) var phase: SucoOpenUIPhase = .streaming
    public private(set) var programState: OpenUIProgramState = .waiting
    public private(set) var bridgeFailure: OpenUIFailureCode? = nil
    public private(set) var blockedCalls: [String] = []
    public private(set) var readOnly: Bool = true
    public private(set) var canSubmit: Bool = false
    public private(set) var theme: IntelligentUIMode = .light
    public private(set) var currentState: OpenUIState = OpenUIState([:])
    public private(set) var submittedActions: Set<String> = []
    public private(set) var pendingActions: Set<String> = []

    @ObservationIgnored private var consumedInitialStateInstanceId: UInt64?
    @ObservationIgnored private var lastAuditedSource: String?
    @ObservationIgnored private var lastAuditResult: OpenUISourceSanitizer.AuditResult = .init(
        sanitizedSource: "",
        hasValidRoot: false,
        hasStreamingRoot: false,
        blockedCalls: [],
        auditFailure: nil
    )
    @ObservationIgnored private var lastEmittedStateJson: String?
    @ObservationIgnored private var lastRuntimeErrors: [SucoOpenUIErrorDTO] = []
    @ObservationIgnored private var lastReportedErrors: [SucoOpenUIErrorDTO] = []
    @ObservationIgnored private var lastStatusKey: String?
    @ObservationIgnored private let auditor: (String, OpenUICapabilities) -> OpenUISourceSanitizer.AuditResult

    @ObservationIgnored public var onEvent: (@MainActor (String, String) -> Void)?
    @ObservationIgnored public var onThemeChanged: (@MainActor (IntelligentUIMode) -> Void)?

    public init() {
        self.auditor = { source, caps in
            OpenUISourceSanitizer.auditAndSanitize(source, capabilities: caps)
        }
    }

    internal init(auditor: @escaping (String, OpenUICapabilities) -> OpenUISourceSanitizer.AuditResult) {
        self.auditor = auditor
    }

    public var isInteractive: Bool {
        bridgeFailure == nil && phase == .final && !readOnly && programState == .accepted
    }

    /// Decodes an atomic `SucoOpenUISnapshot` JSON payload and applies it.
    /// Any unsupported `bridgeVersion` or decode failure immediately transitions into `.bridgeFailure(code)`,
    /// clearing `renderedSource` and disabling interaction instead of silently keeping stale interactive state.
    public func applySnapshotJSON(_ data: Data) {
        let partial = try? JSONDecoder().decode(PartialSnapshotIdentity.self, from: data)
        if let version = partial?.bridgeVersion, version != SucoOpenUISnapshot.supportedBridgeVersion {
            enterBridgeFailure(
                .unsupportedBridgeVersion,
                partial: partial,
                message: "Unsupported OpenUI bridgeVersion: \(version)"
            )
            return
        }
        guard let snapshot = try? JSONDecoder().decode(SucoOpenUISnapshot.self, from: data),
              !snapshot.blockId.isEmpty,
              snapshot.instanceId > 0,
              snapshot.revision > 0,
              snapshot.contentRevision > 0
        else {
            enterBridgeFailure(
                .invalidSnapshot,
                partial: partial,
                message: "Failed to decode valid OpenUI snapshot"
            )
            return
        }
        apply(snapshot)
    }

    /// Applies a validated atomic `SucoOpenUISnapshot` in one consistent state transition.
    public func apply(_ snapshot: SucoOpenUISnapshot) {
        if snapshot.bridgeVersion != SucoOpenUISnapshot.supportedBridgeVersion {
            enterBridgeFailure(
                .unsupportedBridgeVersion,
                partial: PartialSnapshotIdentity(
                    bridgeVersion: snapshot.bridgeVersion,
                    blockId: snapshot.blockId,
                    instanceId: snapshot.instanceId,
                    revision: snapshot.revision,
                    contentRevision: snapshot.contentRevision
                ),
                message: "Unsupported OpenUI bridgeVersion: \(snapshot.bridgeVersion)"
            )
            return
        }
        guard !snapshot.blockId.isEmpty,
              snapshot.instanceId > 0,
              snapshot.revision > 0,
              snapshot.contentRevision > 0
        else {
            enterBridgeFailure(
                .invalidSnapshot,
                partial: PartialSnapshotIdentity(
                    bridgeVersion: snapshot.bridgeVersion,
                    blockId: snapshot.blockId,
                    instanceId: snapshot.instanceId,
                    revision: snapshot.revision,
                    contentRevision: snapshot.contentRevision
                ),
                message: "Invalid OpenUI snapshot identity"
            )
            return
        }

        let isNewInstance = snapshot.instanceId != instanceId || (!blockId.isEmpty && snapshot.blockId != blockId)
        let hadBridgeFailure = bridgeFailure != nil
        bridgeFailure = nil

        if isNewInstance {
            blockId = snapshot.blockId
            instanceId = snapshot.instanceId
            currentState = OpenUIState([:])
            lastEmittedStateJson = currentState.json
            lastRuntimeErrors = []
            lastReportedErrors = []
            lastStatusKey = nil
            consumedInitialStateInstanceId = nil
        } else if blockId.isEmpty {
            blockId = snapshot.blockId
        }

        if snapshot.contentRevision != contentRevision {
            lastRuntimeErrors = []
            lastReportedErrors = []
        }

        revision = snapshot.revision
        contentRevision = snapshot.contentRevision
        phase = snapshot.phase
        readOnly = snapshot.readOnly
        canSubmit = snapshot.canSubmit

        let nextTheme: IntelligentUIMode = snapshot.theme == .dark ? .dark : .light
        if theme != nextTheme {
            theme = nextTheme
            onThemeChanged?(nextTheme)
        }

        let nextSubmitted = Set(snapshot.submittedActionIds.filter(SucoOpenUIActionIdGuard.isSafe))
        if nextSubmitted != submittedActions {
            submittedActions = nextSubmitted
        }

        let nextPending = Set(snapshot.pendingActionIds.filter(SucoOpenUIActionIdGuard.isSafe))
        if nextPending != pendingActions {
            pendingActions = nextPending
        }

        // Consume `initialStateJson` at most once per `instanceId` so later theme/lock/source snapshots
        // can never roll back live interactive state.
        if consumedInitialStateInstanceId != snapshot.instanceId {
            consumedInitialStateInstanceId = snapshot.instanceId
            applyInitialStateOnce(snapshot.initialStateJson)
        }

        // Only run `OpenUISourceSanitizer` when source changed (or on first audit / recovery from bridge failure).
        if hadBridgeFailure || lastAuditedSource != snapshot.source {
            rawSource = snapshot.source
            lastAuditedSource = snapshot.source
            lastAuditResult = auditor(snapshot.source, capabilities)
        } else {
            rawSource = snapshot.source
        }

        blockedCalls = lastAuditResult.blockedCalls
        let evaluation = evaluateProgramState(audit: lastAuditResult, phase: snapshot.phase)
        programState = evaluation.state
        renderedSource = evaluation.renderedSource

        syncDiagnosticsIfNeeded()
        emitStatus()
    }

    /// Source-bound `Binding<OpenUIState>` capturing `(instanceId, blockId)` at view construction time
    /// so delayed writes from a torn-down view are rejected before mutating state or emitting events.
    public func stateBinding(
        forInstanceId capturedInstanceId: UInt64,
        blockId capturedBlockId: String
    ) -> Binding<OpenUIState> {
        Binding(
            get: {
                guard capturedInstanceId == self.instanceId && capturedBlockId == self.blockId else {
                    return OpenUIState([:])
                }
                return self.currentState
            },
            set: { next in
                guard capturedInstanceId == self.instanceId && capturedBlockId == self.blockId else {
                    return
                }
                guard self.isInteractive else {
                    return
                }
                let nextJson = next.json
                if next == self.currentState && nextJson == self.lastEmittedStateJson {
                    return
                }
                self.currentState = next
                self.lastEmittedStateJson = nextJson
                self.onEvent?(
                    "stateChange",
                    SucoOpenUIBridgeJSON.encode(
                        SucoOpenUIStateChangeEvent(
                            blockId: capturedBlockId,
                            instanceId: capturedInstanceId,
                            stateJson: nextJson
                        )
                    )
                )
            }
        )
    }

    public func handleOpenFile(
        path: String,
        line: Int?,
        endLine: Int?,
        blockId capturedBlockId: String,
        instanceId capturedInstanceId: UInt64,
        contentRevision capturedContentRevision: UInt64
    ) {
        guard capturedInstanceId == instanceId,
              capturedBlockId == blockId,
              capturedContentRevision == contentRevision
        else {
            return
        }
        guard isInteractive else { return }
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.utf8.count <= 512,
              !trimmed.unicodeScalars.contains(where: { $0.value < 0x20 })
        else {
            return
        }
        let payload = SucoOpenUIActionBridgeEvent(
            blockId: capturedBlockId,
            instanceId: capturedInstanceId,
            contentRevision: capturedContentRevision,
            type: "open_file",
            actionId: nil,
            message: nil,
            url: nil,
            path: trimmed,
            line: line,
            endLine: endLine,
            customName: nil,
            contextJson: nil,
            formName: nil,
            formStateJson: nil,
            paramsJson: "{}"
        )
        onEvent?("action", SucoOpenUIBridgeJSON.encode(payload))
    }

    public func handleAction(
        _ event: OpenUIActionEvent,
        blockId capturedBlockId: String,
        instanceId capturedInstanceId: UInt64,
        contentRevision capturedContentRevision: UInt64
    ) {
        guard capturedInstanceId == instanceId,
              capturedBlockId == blockId,
              capturedContentRevision == contentRevision
        else {
            return
        }
        // Hard guard: neither streaming, readOnly, nor non-accepted views may emit actions.
        guard isInteractive else { return }

        let payload: SucoOpenUIActionBridgeEvent
        switch event {
        case .continueConversation(let message, _, let actionContext):
            guard canSubmit else { return }
            // Unique submission entry: only accept submits originating from `SubmitButton` carrying a valid
            // `sucoActionId` in `event.params`. Block bare `@ToAssistant` and no-action Button/IconButton/Pressable.
            guard case .string(let actionIdText)? = event.params[key: "sucoActionId"]?.kind,
                  SucoOpenUIActionIdGuard.isSafe(actionIdText.string)
            else {
                return
            }
            let actionId = actionIdText.string
            if submittedActions.contains(actionId) || pendingActions.contains(actionId) {
                return
            }
            let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, !trimmed.hasPrefix("/") else {
                return
            }
            payload = SucoOpenUIActionBridgeEvent(
                blockId: capturedBlockId,
                instanceId: capturedInstanceId,
                contentRevision: capturedContentRevision,
                type: "submit",
                actionId: actionId,
                message: message,
                url: nil,
                path: nil,
                line: nil,
                endLine: nil,
                customName: nil,
                contextJson: nil,
                formName: actionContext.formName,
                formStateJson: nil,
                paramsJson: event.params.jsonString
            )
        case .openURL(let url, let actionContext):
            guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
                return
            }
            payload = SucoOpenUIActionBridgeEvent(
                blockId: capturedBlockId,
                instanceId: capturedInstanceId,
                contentRevision: capturedContentRevision,
                type: "open_url",
                actionId: nil,
                message: nil,
                url: url.absoluteString,
                path: nil,
                line: nil,
                endLine: nil,
                customName: nil,
                contextJson: nil,
                formName: actionContext.formName,
                formStateJson: nil,
                paramsJson: event.params.jsonString
            )
        case .custom:
            // Disallow arbitrary undeclared custom actions.
            return
        }

        onEvent?("action", SucoOpenUIBridgeJSON.encode(payload))
    }

    public func handleErrors(
        _ errors: [OpenUIError],
        blockId capturedBlockId: String,
        instanceId capturedInstanceId: UInt64,
        revision capturedRevision: UInt64,
        contentRevision capturedContentRevision: UInt64
    ) {
        guard capturedInstanceId == instanceId,
              capturedBlockId == blockId,
              capturedRevision == revision,
              capturedContentRevision == contentRevision
        else {
            return
        }
        lastRuntimeErrors = errors.map(SucoOpenUIErrorDTO.init)
        syncDiagnosticsIfNeeded()
        emitStatus()
    }

    // MARK: - Private helpers

    private struct PartialSnapshotIdentity: Decodable {
        let bridgeVersion: Int?
        let blockId: String?
        let instanceId: UInt64?
        let revision: UInt64?
        let contentRevision: UInt64?
    }

    private func evaluateProgramState(
        audit: OpenUISourceSanitizer.AuditResult,
        phase: SucoOpenUIPhase
    ) -> (state: OpenUIProgramState, renderedSource: String) {
        switch phase {
        case .streaming:
            // Unsafe source is immediately blocked from entering `OpenUIView`, while external program state
            // stays `.waiting` so mid-stream updates never flash a fallback card.
            if audit.auditFailure != nil {
                return (.waiting, "")
            }
            if audit.hasStreamingRoot || audit.hasValidRoot {
                return (.accepted, audit.sanitizedSource)
            }
            return (.waiting, "")

        case .final:
            if let failure = audit.auditFailure {
                return (.rejected(failure), "")
            }
            if audit.hasValidRoot {
                return (.accepted, audit.sanitizedSource)
            }
            return (.rejected(.missingRoot), "")
        }
    }

    private func enterBridgeFailure(
        _ code: OpenUIFailureCode,
        partial: PartialSnapshotIdentity?,
        message: String
    ) {
        if let incomingBlockId = partial?.blockId, !incomingBlockId.isEmpty {
            blockId = incomingBlockId
        }
        if let incomingInstanceId = partial?.instanceId, incomingInstanceId > 0 {
            instanceId = incomingInstanceId
        }
        if let incomingRevision = partial?.revision, incomingRevision > 0 {
            revision = incomingRevision
        }
        if let incomingContentRevision = partial?.contentRevision, incomingContentRevision > 0 {
            contentRevision = incomingContentRevision
        }

        bridgeFailure = code
        programState = .rejected(code)
        renderedSource = ""
        readOnly = true
        canSubmit = false
        lastRuntimeErrors = []

        let bridgeError = SucoOpenUIErrorDTO(
            source: "bridge",
            code: code.rawValue,
            message: message
        )
        lastReportedErrors = [bridgeError]
        onEvent?(
            "error",
            SucoOpenUIBridgeJSON.encode(
                SucoOpenUIErrorsEvent(
                    blockId: blockId,
                    instanceId: instanceId,
                    revision: revision,
                    contentRevision: contentRevision,
                    errors: [bridgeError]
                )
            )
        )
        lastStatusKey = nil
        emitStatus()
    }

    private func applyInitialStateOnce(_ stateJson: String?) {
        guard let trimmed = stateJson?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            currentState = OpenUIState([:])
            lastEmittedStateJson = currentState.json
            return
        }
        guard let parsed = try? OpenUIState(json: trimmed) else {
            currentState = OpenUIState([:])
            lastEmittedStateJson = currentState.json
            return
        }
        currentState = parsed
        lastEmittedStateJson = parsed.json
    }

    private func syncDiagnosticsIfNeeded() {
        var combined = lastRuntimeErrors
        if !blockedCalls.isEmpty {
            let blockedList = Array(Set(blockedCalls)).sorted().joined(separator: ", ")
            combined.append(
                SucoOpenUIErrorDTO(
                    source: "security",
                    code: "blocked-call",
                    message: "Blocked disallowed OpenUI calls: \(blockedList)"
                )
            )
        }
        if case .rejected(let code) = programState, !combined.contains(where: { $0.code == code.rawValue }) {
            combined.append(
                SucoOpenUIErrorDTO(
                    source: "program",
                    code: code.rawValue,
                    message: Self.failureMessage(for: code)
                )
            )
        }
        guard combined != lastReportedErrors else { return }
        lastReportedErrors = combined
        onEvent?(
            "error",
            SucoOpenUIBridgeJSON.encode(
                SucoOpenUIErrorsEvent(
                    blockId: blockId,
                    instanceId: instanceId,
                    revision: revision,
                    contentRevision: contentRevision,
                    errors: combined
                )
            )
        )
    }

    private static func failureMessage(for code: OpenUIFailureCode) -> String {
        switch code {
        case .missingRoot: return "OpenUI program has no valid root component"
        case .unsupportedDynamicRoot: return "Dynamic root expressions are not supported"
        case .auditUnavailable: return "OpenUI security auditor is unavailable"
        case .policyViolation: return "OpenUI program violated runtime security policy"
        case .invalidSnapshot: return "Invalid OpenUI bridge snapshot"
        case .unsupportedBridgeVersion: return "Unsupported OpenUI bridge version"
        }
    }

    private func emitStatus() {
        let stateName = programState.wireName
        let failureCode = programState.failureCode
        let errorCount = lastReportedErrors.count
        let statusKey = "\(blockId)|\(instanceId)|\(revision)|\(contentRevision)|\(stateName)|\(failureCode?.rawValue ?? "")|\(errorCount)|\(blockedCalls.count)"
        guard statusKey != lastStatusKey else { return }
        lastStatusKey = statusKey
        onEvent?(
            "status",
            SucoOpenUIBridgeJSON.encode(
                SucoOpenUIStatusEvent(
                    blockId: blockId,
                    instanceId: instanceId,
                    revision: revision,
                    contentRevision: contentRevision,
                    state: stateName,
                    failureCode: failureCode,
                    errorCount: errorCount,
                    blockedCalls: blockedCalls
                )
            )
        )
    }
}
