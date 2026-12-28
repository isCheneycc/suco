import Foundation
import OpenUI
import OpenUIIntelligentUI
import SwiftUI

// MARK: - Suco Action ID Guard (exact parity with @suco/protocol isSafeUiActionId)

public enum SucoOpenUIActionIdGuard {
    private static let forbidden: Set<String> = [
        "__proto__",
        "constructor",
        "prototype",
        "toString",
        "valueOf",
        "hasOwnProperty",
        "isPrototypeOf",
        "propertyIsEnumerable",
        "toLocaleString",
        "__defineGetter__",
        "__defineSetter__",
        "__lookupGetter__",
        "__lookupSetter__",
    ]

    public static func isSafe(_ raw: String) -> Bool {
        let count = raw.utf8.count
        guard count >= 1 && count <= 64, !forbidden.contains(raw) else { return false }
        for (idx, byte) in raw.utf8.enumerated() {
            let isAlphaNum =
                (byte >= 65 && byte <= 90) ||
                (byte >= 97 && byte <= 122) ||
                (byte >= 48 && byte <= 57)
            if idx == 0 {
                if !isAlphaNum { return false }
            } else {
                let isExtra = byte == 95 || byte == 46 || byte == 45 // _ . -
                if !isAlphaNum && !isExtra { return false }
            }
        }
        return true
    }
}

// MARK: - Suco SwiftUI Environment Hooks

public struct SucoOpenFileHandler: Sendable {
    let run: @MainActor (String, Int?, Int?) -> Void

    public init(run: @escaping @MainActor (String, Int?, Int?) -> Void) {
        self.run = run
    }
}

extension EnvironmentValues {
    @Entry public var sucoSubmittedActions: Set<String> = []
    @Entry public var sucoPendingActions: Set<String> = []
    @Entry public var sucoOpenUIReadOnly: Bool = false
    @Entry public var sucoOpenUICanSubmit: Bool = true
    @Entry public var sucoOpenFileHandler: SucoOpenFileHandler? = nil
}

// MARK: - Extended Suco Components (Official OpenUILibrary.extend, Zero Fork)

public enum SucoSubmitButtonVariant: String, OpenUIChoice {
    case solid, outline, soft, ghost
}

/// Sends a visible user message to the assistant with a stable single-use actionId.
/// Validates any enclosing Form before firing and locks individually once submitted.
@OpenUIName("SubmitButton")
@OpenUIComponent
public struct SucoSubmitButton: View {
    public var label: String
    public var actionId: String
    public var message: String
    public var variant: SucoSubmitButtonVariant?
    public var disabled: Bool?
    public var block: Bool?

    @Environment(\.openUITrigger) private var trigger
    @Environment(\.openUIIsStreaming) private var isStreaming
    @Environment(\.sucoSubmittedActions) private var submittedActions
    @Environment(\.sucoPendingActions) private var pendingActions
    @Environment(\.sucoOpenUIReadOnly) private var readOnly
    @Environment(\.sucoOpenUICanSubmit) private var canSubmit
    @Environment(\.colorScheme) private var colorScheme
    @State private var isHovered = false

    public var body: some View {
        let validId = SucoOpenUIActionIdGuard.isSafe(actionId)
        let isSubmitted = validId && submittedActions.contains(actionId)
        let isPending = validId && !isSubmitted && pendingActions.contains(actionId)
        let isEnabled = validId && disabled != true && !isStreaming && !readOnly && canSubmit && !isSubmitted && !isPending
        let styleVariant = variant ?? .solid
        let isDark = colorScheme == .dark

        Button {
            guard isEnabled else { return }
            let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, !trimmed.hasPrefix("/") else { return }
            trigger(
                message,
                nil,
                validateForm: true,
                itemContext: .record([("sucoActionId", .string(actionId))])
            )
        } label: {
            HStack(spacing: 6) {
                if isPending {
                    ProgressView()
                        .controlSize(.small)
                } else if isSubmitted {
                    Image(systemName: "checkmark")
                        .font(.system(size: 12, weight: .semibold))
                }
                Text(verbatim: label)
                    .font(.system(size: 13.5, weight: .medium))
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .foregroundStyle(foregroundColor(variant: styleVariant, isDark: isDark))
            .padding(.horizontal, styleVariant == .ghost ? 10 : 15)
            .padding(.vertical, 6)
            .frame(maxWidth: block == true ? .infinity : nil, minHeight: 34)
            .background {
                if let bg = backgroundColor(variant: styleVariant, isDark: isDark, hovered: isEnabled && isHovered) {
                    Capsule().fill(bg)
                }
            }
            .overlay {
                if styleVariant == .outline {
                    Capsule().strokeBorder(
                        (isDark ? Color.white : Color.black).opacity(0.16),
                        lineWidth: 1
                    )
                }
            }
            .contentShape(.interaction, Capsule())
            .opacity(isEnabled ? 1 : (isSubmitted ? 0.52 : 0.44))
        }
        .buttonStyle(.plain)
        .disabled(!isEnabled)
        .onHover { isHovered = $0 }
        .accessibilityLabel(Text(verbatim: isSubmitted ? "\(label) (submitted)" : label))
    }

    private func foregroundColor(variant: SucoSubmitButtonVariant, isDark: Bool) -> Color {
        if variant == .solid {
            return isDark ? Color(red: 0.08, green: 0.08, blue: 0.09) : .white
        }
        return isDark ? Color.white.opacity(0.92) : Color.black.opacity(0.88)
    }

    private func backgroundColor(variant: SucoSubmitButtonVariant, isDark: Bool, hovered: Bool) -> Color? {
        let ink = isDark ? Color.white : Color.black
        switch variant {
        case .solid:
            return ink.opacity(hovered ? 0.84 : 0.94)
        case .outline:
            return hovered ? ink.opacity(0.06) : Color.clear
        case .soft:
            return ink.opacity(hovered ? 0.12 : 0.07)
        case .ghost:
            return hovered ? ink.opacity(0.06) : nil
        }
    }
}

/// Clickable workspace file reference chip opening the file (and optional line) in Suco's Workbench.
@OpenUIName("FileRef")
@OpenUIComponent
public struct SucoFileRef: View {
    public var path: String
    public var label: String?
    public var line: Int?
    public var endLine: Int?

    @Environment(\.openUIIsStreaming) private var isStreaming
    @Environment(\.sucoOpenUIReadOnly) private var readOnly
    @Environment(\.sucoOpenFileHandler) private var openFileHandler
    @Environment(\.colorScheme) private var colorScheme
    @State private var isHovered = false

    public var body: some View {
        let cleanPath = path.trimmingCharacters(in: .whitespacesAndNewlines)
        let validPath = !cleanPath.isEmpty && cleanPath.utf8.count <= 512 && !cleanPath.unicodeScalars.contains { $0.value < 0x20 }
        let safeLine: Int? = line.flatMap { ($0 >= 1 && $0 <= 1_000_000) ? $0 : nil }
        let safeEndLine: Int? = endLine.flatMap { (end: Int) -> Int? in
            guard let start = safeLine, end >= start, end <= 1_000_000 else { return nil }
            return end
        }
        let isEnabled = validPath && !isStreaming && !readOnly && openFileHandler != nil
        let displayTitle: String = {
            if let label, !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return label
            }
            let base = (cleanPath as NSString).lastPathComponent
            return base.isEmpty ? cleanPath : base
        }()
        let lineSuffix: String? = {
            guard let safeLine else { return nil }
            if let safeEndLine, safeEndLine > safeLine {
                return ":\(safeLine)-\(safeEndLine)"
            }
            return ":\(safeLine)"
        }()
        let isDark = colorScheme == .dark
        let ink = isDark ? Color.white : Color.black

        Button {
            guard isEnabled else { return }
            openFileHandler?.run(cleanPath, safeLine, safeEndLine)
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "doc.text")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(ink.opacity(0.62))
                Text(verbatim: displayTitle)
                    .font(.system(size: 12.5, weight: .medium, design: .monospaced))
                    .foregroundStyle(ink.opacity(0.9))
                    .lineLimit(1)
                    .truncationMode(.middle)
                if let lineSuffix {
                    Text(verbatim: lineSuffix)
                        .font(.system(size: 11.5, weight: .regular, design: .monospaced))
                        .foregroundStyle(ink.opacity(0.55))
                }
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(ink.opacity(isEnabled && isHovered ? 0.10 : 0.055))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .strokeBorder(ink.opacity(0.12), lineWidth: 1)
            )
            .opacity(isEnabled ? 1 : 0.55)
        }
        .buttonStyle(.plain)
        .disabled(!isEnabled)
        .onHover { isHovered = $0 }
        .help(cleanPath)
        .accessibilityLabel(Text(verbatim: lineSuffix.map { "\(displayTitle)\($0)" } ?? displayTitle))
    }
}

// MARK: - Suco Extended OpenUI Library

public enum SucoOpenUILibrary {
    /// Active Suco OpenUI library: official `IntelligentUI.library` extended with `SubmitButton` and `FileRef`
    /// via the public `OpenUILibrary.extend` API (zero upstream fork).
    public static let library: OpenUILibrary = IntelligentUI.library.extend(
        components: [SucoSubmitButton.self, SucoFileRef.self],
        componentGroups: [
            OpenUIGroup(
                "Suco Actions & Files",
                [SucoSubmitButton.self, SucoFileRef.self],
                notes: [
                    #"- Use SubmitButton(label, actionId, message, variant?, disabled?, block?) for sending a visible user reply to the assistant. actionId must be a unique static string literal in the block (letters/digits/._-, never inside @Each); message must construct the full visible reply text (non-empty, never starting with "/")."#,
                    #"- Use regular Button(..., @Set(...) / @Reset(...) / @OpenUrl(...)) for local interactive state changes and links; do not omit Button's action to reply."#,
                    #"- Use FileRef(path, label?, line?, endLine?) to reference workspace files so the user can jump directly to them in Suco."#,
                ]
            ),
        ]
    )
}
