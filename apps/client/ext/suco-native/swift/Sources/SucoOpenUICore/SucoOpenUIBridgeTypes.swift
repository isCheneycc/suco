import Foundation
import OpenUI

/// Fixed runtime capability flags owned by `SucoOpenUICore` (never configurable by external bridge props).
public struct OpenUICapabilities: Equatable, Sendable {
    public let images: Bool
    public let tools: Bool

    public init(images: Bool, tools: Bool) {
        self.images = images
        self.tools = tools
    }

    /// Production Suco capability policy: external image fetches and tool/query/mutation execution are disabled.
    public static let production = OpenUICapabilities(images: false, tools: false)
}

/// Explicit rejection/failure reason codes reported by `SucoOpenUICore`.
public enum OpenUIFailureCode: String, Encodable, Sendable, Equatable {
    case missingRoot = "missing_root"
    case unsupportedDynamicRoot = "unsupported_dynamic_root"
    case auditUnavailable = "audit_unavailable"
    case policyViolation = "policy_violation"
    case invalidSnapshot = "invalid_snapshot"
    case unsupportedBridgeVersion = "unsupported_bridge_version"
}

/// Explicit program rendering lifecycle state machine, strictly decoupled from view layout/height.
public enum OpenUIProgramState: Equatable, Sendable {
    case waiting
    case accepted
    case rejected(OpenUIFailureCode)

    public var wireName: String {
        switch self {
        case .waiting: return "waiting"
        case .accepted: return "accepted"
        case .rejected: return "rejected"
        }
    }

    public var failureCode: OpenUIFailureCode? {
        if case .rejected(let code) = self {
            return code
        }
        return nil
    }
}

public enum SucoOpenUIPhase: String, Decodable, Sendable, Equatable {
    case streaming
    case final
}

public enum SucoOpenUITheme: String, Decodable, Sendable, Equatable {
    case light
    case dark
}

/// Atomic, complete snapshot sent from JS through Rust FFI into `SucoOpenUICore`.
/// Every field is required so partial/torn prop delivery is structurally impossible.
public struct SucoOpenUISnapshot: Decodable, Sendable, Equatable {
    public static let supportedBridgeVersion = 1

    public let bridgeVersion: Int
    public let blockId: String
    public let instanceId: UInt64
    public let revision: UInt64
    public let contentRevision: UInt64
    public let source: String
    public let phase: SucoOpenUIPhase
    public let readOnly: Bool
    public let canSubmit: Bool
    public let theme: SucoOpenUITheme
    public let submittedActionIds: [String]
    public let pendingActionIds: [String]
    public let initialStateJson: String?

    enum CodingKeys: String, CodingKey {
        case bridgeVersion
        case blockId
        case instanceId
        case revision
        case contentRevision
        case source
        case phase
        case readOnly
        case canSubmit
        case theme
        case submittedActionIds
        case pendingActionIds
        case initialStateJson
    }

    public init(
        bridgeVersion: Int = SucoOpenUISnapshot.supportedBridgeVersion,
        blockId: String,
        instanceId: UInt64,
        revision: UInt64,
        contentRevision: UInt64,
        source: String,
        phase: SucoOpenUIPhase,
        readOnly: Bool,
        canSubmit: Bool,
        theme: SucoOpenUITheme,
        submittedActionIds: [String] = [],
        pendingActionIds: [String] = [],
        initialStateJson: String? = nil
    ) {
        self.bridgeVersion = bridgeVersion
        self.blockId = blockId
        self.instanceId = instanceId
        self.revision = revision
        self.contentRevision = contentRevision
        self.source = source
        self.phase = phase
        self.readOnly = readOnly
        self.canSubmit = canSubmit
        self.theme = theme
        self.submittedActionIds = submittedActionIds
        self.pendingActionIds = pendingActionIds
        self.initialStateJson = initialStateJson
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.bridgeVersion = try container.decode(Int.self, forKey: .bridgeVersion)
        self.blockId = try container.decode(String.self, forKey: .blockId)
        self.instanceId = try container.decode(UInt64.self, forKey: .instanceId)
        self.revision = try container.decode(UInt64.self, forKey: .revision)
        self.contentRevision = try container.decode(UInt64.self, forKey: .contentRevision)
        self.source = try container.decode(String.self, forKey: .source)
        self.phase = try container.decode(SucoOpenUIPhase.self, forKey: .phase)
        self.readOnly = try container.decode(Bool.self, forKey: .readOnly)
        self.canSubmit = try container.decode(Bool.self, forKey: .canSubmit)
        self.theme = try container.decode(SucoOpenUITheme.self, forKey: .theme)
        self.submittedActionIds = try container.decode([String].self, forKey: .submittedActionIds)
        self.pendingActionIds = try container.decode([String].self, forKey: .pendingActionIds)
        guard container.contains(.initialStateJson) else {
            throw DecodingError.keyNotFound(
                CodingKeys.initialStateJson,
                DecodingError.Context(
                    codingPath: container.codingPath,
                    debugDescription: "Missing required key initialStateJson"
                )
            )
        }
        self.initialStateJson = try container.decodeIfPresent(String.self, forKey: .initialStateJson)
    }
}

public struct SucoOpenUIStateChangeEvent: Encodable, Sendable {
    public let blockId: String
    public let instanceId: UInt64
    public let stateJson: String
}

public struct SucoOpenUIActionBridgeEvent: Encodable, Sendable {
    public let blockId: String
    public let instanceId: UInt64
    public let contentRevision: UInt64
    public let type: String
    public let actionId: String?
    public let message: String?
    public let url: String?
    public let path: String?
    public let line: Int?
    public let endLine: Int?
    public let customName: String?
    public let contextJson: String?
    public let formName: String?
    public let formStateJson: String?
    public let paramsJson: String
}

public struct SucoOpenUIErrorDTO: Encodable, Sendable, Equatable {
    public let source: String
    public let code: String
    public let message: String
    public let statementId: String?
    public let component: String?
    public let path: String?
    public let hint: String?

    public init(_ error: OpenUIError) {
        self.source = error.source.rawValue
        self.code = error.code.rawValue
        self.message = error.message
        self.statementId = error.statementId
        self.component = error.component
        self.path = error.path
        self.hint = error.hint
    }

    public init(
        source: String,
        code: String,
        message: String,
        statementId: String? = nil,
        component: String? = nil,
        path: String? = nil,
        hint: String? = nil
    ) {
        self.source = source
        self.code = code
        self.message = message
        self.statementId = statementId
        self.component = component
        self.path = path
        self.hint = hint
    }
}

public struct SucoOpenUIErrorsEvent: Encodable, Sendable {
    public let blockId: String
    public let instanceId: UInt64
    public let revision: UInt64
    public let contentRevision: UInt64
    public let errors: [SucoOpenUIErrorDTO]
}

public struct SucoOpenUIStatusEvent: Encodable, Sendable {
    public let blockId: String
    public let instanceId: UInt64
    public let revision: UInt64
    public let contentRevision: UInt64
    public let state: String
    public let failureCode: OpenUIFailureCode?
    public let errorCount: Int
    public let blockedCalls: [String]
}

public enum SucoOpenUIBridgeJSON {
    private static let encoder: JSONEncoder = {
        let enc = JSONEncoder()
        enc.outputFormatting = [.sortedKeys]
        return enc
    }()

    public static func encode<T: Encodable>(_ value: T) -> String {
        guard let data = try? encoder.encode(value),
              let text = String(data: data, encoding: .utf8)
        else {
            return "{}"
        }
        return text
    }
}
