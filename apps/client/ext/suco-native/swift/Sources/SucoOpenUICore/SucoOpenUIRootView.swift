import OpenUI
import OpenUIIntelligentUI
import SwiftUI

/// Platform-agnostic SwiftUI host view wrapping official `OpenUIView` + `SucoOpenUILibrary.library`.
/// Pins content to `.topLeading`, captures `(blockId, instanceId, contentRevision)` at closure creation
/// time so delayed callbacks from torn-down instances can never be re-tagged onto a newer instance,
/// and delegates geometry height notifications directly to the platform adapter (DIP).
public struct SucoOpenUIRootView: View {
    let model: SucoOpenUIHostModel
    let onGeometryHeightChanged: ((CGFloat) -> Void)?

    public init(
        model: SucoOpenUIHostModel,
        onGeometryHeightChanged: ((CGFloat) -> Void)? = nil
    ) {
        self.model = model
        self.onGeometryHeightChanged = onGeometryHeightChanged
    }

    public var body: some View {
        let capturedBlockId = model.blockId
        let capturedInstanceId = model.instanceId
        let capturedRevision = model.revision
        let capturedContentRevision = model.contentRevision

        Group {
            if !model.renderedSource.isEmpty {
                OpenUIView(
                    model.renderedSource,
                    isStreaming: model.phase == .streaming,
                    state: model.stateBinding(
                        forInstanceId: capturedInstanceId,
                        blockId: capturedBlockId
                    )
                )
                .id(capturedInstanceId)
                .openUILibrary(SucoOpenUILibrary.library)
                .intelligentUIMode(model.theme)
                .environment(\.sucoSubmittedActions, model.submittedActions)
                .environment(\.sucoPendingActions, model.pendingActions)
                .environment(\.sucoOpenUIReadOnly, model.readOnly)
                .environment(\.sucoOpenUICanSubmit, model.canSubmit)
                .environment(
                    \.sucoOpenFileHandler,
                    SucoOpenFileHandler { path, line, endLine in
                        model.handleOpenFile(
                            path: path,
                            line: line,
                            endLine: endLine,
                            blockId: capturedBlockId,
                            instanceId: capturedInstanceId,
                            contentRevision: capturedContentRevision
                        )
                    }
                )
                .onOpenUIAction { event in
                    model.handleAction(
                        event,
                        blockId: capturedBlockId,
                        instanceId: capturedInstanceId,
                        contentRevision: capturedContentRevision
                    )
                }
                .onOpenUIError { errors in
                    model.handleErrors(
                        errors,
                        blockId: capturedBlockId,
                        instanceId: capturedInstanceId,
                        revision: capturedRevision,
                        contentRevision: capturedContentRevision
                    )
                }
                .disabled(model.readOnly && model.phase == .final)
            } else {
                Color.clear.frame(height: 0)
            }
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
        .fixedSize(horizontal: false, vertical: true)
        .onGeometryChange(for: CGFloat.self) { proxy in
            proxy.size.height
        } action: { newHeight in
            onGeometryHeightChanged?(newHeight)
        }
    }
}
