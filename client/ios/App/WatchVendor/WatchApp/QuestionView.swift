import SwiftUI
import TaroBirdWatchCore

struct QuestionView: View {
    let form: WatchQuestionForm
    @EnvironmentObject var store: WatchStore
    @Environment(\.isLuminanceReduced) private var dimmed
    @State private var answers: [QuestionAnswer] = []
    @State private var step = 0
    @State private var scope: String?
    @State private var loaded = false
    @State private var review = false
    @State private var error: String?

    private var sameScope: Bool {
        guard let scope else { return false }
        return store.snapshot?.scope == scope
    }
    private var formPresent: Bool { sameScope && store.questions.contains(form) }
    private var conversation: WatchConversation? { store.conversations.first { $0.id == form.conversationId } }
    private var canSubmit: Bool { formPresent && store.snapshot?.isStale() == false && conversation?.canSend == true }

    private var activeSubmission: OutboxItem? {
#if DEBUG
        if let preview = previewSubmission { return preview }
#endif
        guard sameScope, let item = store.questionSubmission(form.id), item.command.scope == scope else {
            return nil
        }
        return item
    }

    private func showsOwnSubmission(_ sent: OutboxItem) -> Bool {
        switch sent.state {
        case .phoneAccepted, .delivered, .rejected, .expired:
            return true
        case .queued:
            return formPresent
        }
    }

    private struct ScrollResetKey: Equatable {
        let step: Int
        let review: Bool
        let submissionId: String?
        let submissionState: DeliveryState?
        let formPresent: Bool
    }

    private var scrollResetKey: ScrollResetKey {
        ScrollResetKey(
            step: step,
            review: review,
            submissionId: activeSubmission?.id,
            submissionState: activeSubmission?.state,
            formPresent: formPresent
        )
    }

#if DEBUG
    private var previewSubmission: OutboxItem? {
        guard WatchPreview.enabled else { return nil }
        let previewScope = scope ?? store.snapshot?.scope ?? "demo-watch-v1"
        let delivery: DeliveryState
        switch WatchPreview.screen {
        case "question-delivered": delivery = .delivered
        case "question-phone-accepted": delivery = .phoneAccepted
        case "question-rejected-closed": delivery = .rejected
        default: return nil
        }
        var item = OutboxItem(command: WatchCommand(
            id: "demo_answer_preview",
            scope: previewScope,
            kind: .answerQuestion,
            conversationId: form.conversationId,
            text: L("回答助手提问", "Answer to assistant"),
            questionId: form.id,
            answers: [QuestionAnswer(selected: [0])]
        ))
        item.state = delivery
        return item
    }
#endif

    private func selectedCount(for question: WatchQuestion, answer: QuestionAnswer) -> Int {
        let hasText = !answer.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return answer.selected.count + (hasText ? 1 : 0)
    }

    private func checkStep() -> Bool {
        let question = form.questions[step]
        let answer = answers[step]
        let trimmedText = answer.text.trimmingCharacters(in: .whitespacesAndNewlines)
        let count = selectedCount(for: question, answer: answer)

        if answer.text.count > Wire.maxText || answer.text.utf8.count > 4000 {
            error = L("补充回答超过 500 字上限，请精简后再继续。", "Custom answer exceeds the 500-character limit.")
            return false
        }
        if question.required && count == 0 {
            error = question.options.isEmpty
                ? L("此题为必答题，请先语音或输入回答。", "Required. Dictate or type an answer.")
                : L("此题为必答题，请至少选择一项。", "Required. Choose at least one option.")
            return false
        }
        if question.multiple && count > 0 {
            if let minCount = question.minimum, count < minCount {
                error = L("请至少选择 \(minCount) 项（当前已选 \(count) 项）。", "Choose at least \(minCount) (\(count) selected).")
                return false
            }
            if let maxCount = question.maximum, count > maxCount {
                error = L("最多可选 \(maxCount) 项（当前已选 \(count) 项），请取消多余选项。", "Choose at most \(maxCount) (\(count) selected).")
                return false
            }
        }
        if !question.multiple && count > 1 && !trimmedText.isEmpty {
            error = L("单选与补充回答只能保留一项。", "Keep either one choice or a custom answer.")
            return false
        }

        var single = form
        single.questions = [question]
        do {
            try single.validate(answers: [answer])
            error = nil
            return true
        } catch {
            self.error = L("请检查此题回答与所选数量。", "Check this answer and selection limits.")
            return false
        }
    }

    private func save() {
        if loaded && formPresent && activeSubmission == nil && !answers.isEmpty {
            store.saveAnswers(answers, step: step, form: form, scope: scope)
        }
    }

    var body: some View {
        let ownSubmission = loaded ? activeSubmission.flatMap { showsOwnSubmission($0) ? $0 : nil } : nil
        let showStaleSync = loaded && formPresent && store.snapshot?.isStale() == true && (ownSubmission == nil || ownSubmission?.state == .rejected || ownSubmission?.state == .expired)

        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 9) {
                    Color.clear
                        .frame(height: 0)
                        .id("question-top")

                    if loaded {
                        if let sent = ownSubmission {
                            submittedContent(sent)
                        } else if !formPresent {
                            questionChangedContent
                        } else if let reason = form.phoneOnlyReason {
                            phoneOnlyContent(reason: reason)
                        } else if conversation?.canSend != true {
                            BirdEmptyState(
                                symbol: "lock",
                                title: L("当前没有回复权限", "Reply unavailable"),
                                detail: L("请在 iPhone 确认会话权限。", "Check conversation permissions on iPhone.")
                            )
                        } else if answers.indices.contains(step) {
                            questionHeader
                            if review { reviewContent }
                            else { questionContent }
                        }
                    }

                    if let error, ownSubmission == nil {
                        BirdStatusPill(text: error, symbol: "exclamationmark.circle.fill", color: BirdTheme.orange)
                    }

                    if showStaleSync {
                        BirdSurfaceCard(borderColor: BirdTheme.orange.opacity(0.45), tintFill: BirdTheme.orangeSoft, padding: 10) {
                            Label(L("内容已过旧，请先同步最新问题", "Sync the latest question first"), systemImage: "clock.badge.exclamationmark")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(BirdTheme.orange)
                            Text(L("已填答案会保留，同步后可提交。", "Your draft stays saved while syncing."))
                                .font(.caption2)
                                .foregroundStyle(BirdTheme.muted)
                            Button { store.refresh() } label: {
                                Label(L("立即同步", "Sync now"), systemImage: "arrow.clockwise")
                            }
                            .buttonStyle(BirdButtonStyle(compact: true))
                            .disabled(store.syncing)
                        }
                    }

                    if let conversation, !(formPresent && form.phoneOnlyReason != nil && ownSubmission == nil) {
                        Button { store.handoff(conversation) } label: {
                            Label(L("在手机继续", "Continue on iPhone"), systemImage: "iphone")
                        }
                        .buttonStyle(BirdButtonStyle(compact: true))
                    }
                }
                .padding(.horizontal, 8)
                .padding(.bottom, 10)
            }
            .onChange(of: scrollResetKey) { _, _ in
                proxy.scrollTo("question-top", anchor: .top)
                Task { @MainActor in
                    await Task.yield()
                    proxy.scrollTo("question-top", anchor: .top)
                }
            }
        }
        .modifier(BirdWristPrivacy(message: L("抬腕查看问题", "Raise wrist to answer")))
        .navigationTitle(dimmed ? "TaroBird" : (conversation?.title ?? L("回答问题", "Answer")))
        .toolbarTitleDisplayMode(.inline)
        .onAppear {
            if !loaded {
                scope = store.snapshot?.scope
                let draft = store.state.questionDrafts[form.id]
                answers = draft?.answers ?? form.questions.map { _ in QuestionAnswer() }
                step = min(draft?.step ?? 0, max(0, form.questions.count - 1))
                loaded = true
#if DEBUG
                if WatchPreview.enabled && WatchPreview.screen == "question-review" {
                    answers = [QuestionAnswer(selected: [0])]
                    review = true
                } else if WatchPreview.enabled && WatchPreview.screen == "question-multi-review" {
                    answers = form.questions.indices.map { idx in
                        idx == 0 ? QuestionAnswer(selected: [0, 1]) : QuestionAnswer(text: L("希望节奏轻松一些", "Prefer a relaxed pace"))
                    }
                    review = true
                } else if WatchPreview.enabled && WatchPreview.screen == "question-text" {
                    answers = [QuestionAnswer(text: L("周六上午出发比较好", "Saturday morning works best"))]
                }
#endif
            }
        }
        .onChange(of: answers) { _, _ in save() }
        .onChange(of: step) { _, _ in save() }
        .onDisappear { save() }
    }

    private var questionHeader: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(conversation?.botName ?? "TaroBird")
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(BirdTheme.mark)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if review {
                    Text(L("核对提交", "Review"))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(BirdTheme.control)
                } else {
                    Text("\(step + 1) / \(form.questions.count)")
                        .font(.caption2.weight(.semibold))
                        .monospacedDigit()
                        .foregroundStyle(BirdTheme.mark)
                        .accessibilityLabel(L("问题", "Question") + " \(step + 1) / \(form.questions.count)")
                }
            }
            if form.questions.count > 1 {
                HStack(spacing: 4) {
                    ForEach(form.questions.indices, id: \.self) { index in
                        Capsule()
                            .fill(review || index <= step ? BirdTheme.control : BirdTheme.elevated)
                            .frame(height: 3)
                    }
                }
                .accessibilityHidden(true)
            }
        }
    }

    @ViewBuilder private func phoneOnlyContent(reason: String) -> some View {
        if let botName = conversation?.botName {
            Text(botName)
                .font(.caption2.weight(.medium))
                .foregroundStyle(BirdTheme.mark)
        }
        BirdEmptyState(
            symbol: "iphone",
            title: L("在手机完整回答", "Answer on iPhone"),
            detail: L(reason, "This question needs the full view on iPhone.")
        )
        if let conversation {
            Button { store.handoff(conversation) } label: {
                Label(L("在手机继续", "Continue on iPhone"), systemImage: "iphone")
            }
            .buttonStyle(BirdButtonStyle(prominent: true))
        }
    }

    @ViewBuilder private var questionChangedContent: some View {
        BirdEmptyState(
            symbol: "clock",
            title: L("问题已更新", "Question changed"),
            detail: sameScope
                ? L("可能已在其他设备回答。返回同步后查看最新状态。", "It may have been answered elsewhere. Sync to see the latest state.")
                : L("账号或连接已变化。返回同步后查看最新状态。", "Account or connection changed. Sync to see the latest state.")
        )
        if activeSubmission?.state == .queued {
            NavigationLink { OutboxView() } label: {
                Label(L("查看待发箱状态", "View outbox delivery"), systemImage: "tray.and.arrow.up")
            }
            .buttonStyle(BirdButtonStyle(compact: true))
        }
    }

    @ViewBuilder private func submittedContent(_ sent: OutboxItem) -> some View {
        let failed = sent.state == .rejected || sent.state == .expired
        let canReanswer = failed && formPresent && conversation?.canSend == true && form.phoneOnlyReason == nil
        let statusColor: Color = sent.state == .delivered
            ? BirdTheme.green
            : sent.state == .rejected
                ? BirdTheme.red
                : sent.state == .expired || sent.state == .queued
                    ? BirdTheme.orange
                    : BirdTheme.mark
        let statusSymbol: String = switch sent.state {
        case .delivered: "checkmark.circle.fill"
        case .phoneAccepted: "iphone"
        case .queued: "tray.and.arrow.up.fill"
        case .rejected: "exclamationmark.triangle.fill"
        case .expired: "clock.badge.exclamationmark"
        }
        let statusTitle: String = switch sent.state {
        case .delivered: L("Host 已接收答案", "Answers received by Host")
        case .phoneAccepted: L("手机已接收答案", "Accepted by iPhone")
        case .queued: L("答案已保存", "Answer saved")
        case .rejected: L("答案未获接收", "Answer not accepted")
        case .expired: L("答案已过期", "Answer expired")
        }

        if let botName = conversation?.botName {
            Text(botName)
                .font(.caption2.weight(.medium))
                .foregroundStyle(BirdTheme.mark)
                .lineLimit(1)
        }

        BirdSurfaceCard(borderColor: statusColor.opacity(0.45), tintFill: statusColor.opacity(0.10)) {
            Label(statusTitle, systemImage: statusSymbol)
                .font(.headline)
                .foregroundStyle(statusColor)
                .fixedSize(horizontal: false, vertical: true)
            Text(sent.state.label)
                .font(.footnote)
                .foregroundStyle(BirdTheme.muted)
                .fixedSize(horizontal: false, vertical: true)
            if sent.state == .delivered {
                Text(L("本机提交已送达主机，助手将继续处理。", "Delivered from this Watch. Your assistant will continue."))
                    .font(.caption2)
                    .foregroundStyle(BirdTheme.softBody)
                    .fixedSize(horizontal: false, vertical: true)
            } else if failed && !canReanswer {
                Text(L("原问题已关闭或已更新，无法在此重新作答。", "This question is closed or updated and can no longer be answered here."))
                    .font(.caption2)
                    .foregroundStyle(BirdTheme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }

        if canReanswer {
            Button {
                store.remove(sent.id)
                step = 0
                review = false
                error = nil
            } label: {
                Label(L("重新作答", "Answer again"), systemImage: "arrow.counterclockwise")
            }
            .buttonStyle(BirdButtonStyle(prominent: true))
        }

        NavigationLink { OutboxView() } label: {
            Label(L("查看待发箱状态", "View outbox delivery"), systemImage: "tray.and.arrow.up")
        }
        .buttonStyle(BirdButtonStyle(prominent: !canReanswer && sent.state != .delivered))
    }

    @ViewBuilder private var questionContent: some View {
        let question = form.questions[step]
        let answer = answers[step]
        let count = selectedCount(for: question, answer: answer)
        let overMax = question.multiple && question.maximum.map { count > $0 } == true
        let hasText = !answer.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty

        if !question.title.isEmpty && question.title != conversation?.title {
            BirdSectionLabel(title: question.title)
        }
        Text(question.prompt)
            .font(.body.weight(.semibold))
            .foregroundStyle(BirdTheme.accent)
            .fixedSize(horizontal: false, vertical: true)
            .privacySensitive()

        selectionRuleSummary(question: question, count: count, overMax: overMax)

        ForEach(question.options.indices, id: \.self) { index in
            let selected = answer.selected.contains(index)
            Button {
                error = nil
                if question.multiple {
                    if selected {
                        answers[step].selected.removeAll { $0 == index }
                    } else {
                        answers[step].selected.append(index)
                    }
                } else {
                    answers[step] = QuestionAnswer(selected: [index])
                }
            } label: {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: optionSymbol(multiple: question.multiple, selected: selected))
                        .font(.body.weight(.semibold))
                        .foregroundStyle(selected ? BirdTheme.control : BirdTheme.muted)
                        .padding(.top, 1)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(question.options[index].label)
                            .font(.body.weight(.medium))
                            .foregroundStyle(BirdTheme.accent)
                            .fixedSize(horizontal: false, vertical: true)
                        if let detail = question.options[index].detail, !detail.isEmpty {
                            Text(detail)
                                .font(.caption2)
                                .foregroundStyle(BirdTheme.muted)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .buttonStyle(BirdOptionButtonStyle(selected: selected))
            .accessibilityAddTraits(selected ? .isSelected : [])
        }

        if question.allowsText {
            if !question.options.isEmpty {
                BirdSectionLabel(title: L("自定义补充", "Custom answer"))
            }
            if hasText {
                customAnswerCard(question: question)
            } else {
                TextFieldLink(prompt: Text(L("说出你的回答", "Say your answer"))) {
                    Label(
                        question.options.isEmpty ? L("语音回答", "Dictate answer") : L("语音补充回答", "Dictate custom answer"),
                        systemImage: "mic.fill"
                    )
                } onSubmit: { value in
                    applyDictatedAnswer(value, question: question)
                }
                .buttonStyle(BirdButtonStyle(prominent: question.options.isEmpty))
            }
        }

        Button {
            if checkStep() {
                if step + 1 == form.questions.count { review = true }
                else { step += 1 }
            }
        } label: {
            Label(
                step + 1 == form.questions.count ? L("检查整份答案", "Review answers") : L("下一题", "Next question"),
                systemImage: step + 1 == form.questions.count ? "checkmark.circle" : "arrow.right"
            )
        }
        .buttonStyle(BirdButtonStyle(prominent: true))
        .padding(.top, 2)

        if step > 0 {
            Button {
                step -= 1
                error = nil
            } label: {
                Label(L("上一题", "Previous"), systemImage: "arrow.left")
            }
            .buttonStyle(BirdButtonStyle(compact: true))
        }
    }

    private func optionSymbol(multiple: Bool, selected: Bool) -> String {
        if multiple {
            return selected ? "checkmark.square.fill" : "square"
        }
        return selected ? "checkmark.circle.fill" : "circle"
    }

    private func selectionRuleSummary(question: WatchQuestion, count: Int, overMax: Bool) -> some View {
        let mode = question.multiple
            ? L("可多选", "Multiple")
            : question.options.isEmpty
                ? L("语音回答", "Voice answer")
                : question.allowsText
                    ? L("单选或语音", "One choice or voice")
                    : L("单选", "Choose one")
        let limits = [
            question.minimum.map { L("至少 \($0)", "Min \($0)") },
            question.maximum.map { L("最多 \($0)", "Max \($0)") },
            !question.required ? L("选填", "Optional") : nil
        ].compactMap { $0 }

        return VStack(alignment: .leading, spacing: 4) {
            Text(([mode] + limits).joined(separator: " · "))
                .font(.caption2)
                .foregroundStyle(BirdTheme.muted)
                .fixedSize(horizontal: false, vertical: true)
            if question.multiple && count > 0 {
                Text(L("已选 \(count) 项", "\(count) selected"))
                    .font(.caption2.weight(.semibold))
                    .monospacedDigit()
                    .foregroundStyle(overMax ? BirdTheme.orange : BirdTheme.green)
            }
        }
    }

    private func applyDictatedAnswer(_ value: String, question: WatchQuestion) {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            error = L("没有识别到文字，原答案已保留。", "No text recognized. Your answer is kept.")
            return
        }
        answers[step].text = value
        if !question.multiple { answers[step].selected = [] }
        error = nil
    }

    private func customAnswerCard(question: WatchQuestion) -> some View {
        let currentText = answers[step].text
        let tooLong = currentText.count > Wire.maxText || currentText.utf8.count > 4000
        return BirdSurfaceCard(borderColor: tooLong ? BirdTheme.red : BirdTheme.control, tintFill: BirdTheme.controlSoft) {
            HStack {
                Label(L("已补充回答", "Custom answer"), systemImage: "text.bubble.fill")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(BirdTheme.control)
                Spacer(minLength: 4)
                Text("\(currentText.count)/\(Wire.maxText)")
                    .font(.caption2)
                    .monospacedDigit()
                    .foregroundStyle(tooLong ? BirdTheme.red : BirdTheme.muted)
            }
            TextField(L("编辑这段回答", "Edit answer"), text: Binding(
                get: { answers[step].text },
                set: { value in
                    answers[step].text = value
                    if !question.multiple && !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        answers[step].selected = []
                    }
                    error = nil
                }
            ), axis: .vertical)
            .font(.body)
            .privacySensitive()
            HStack(spacing: 6) {
                TextFieldLink(prompt: Text(L("重新说出你的回答", "Say your answer again"))) {
                    Label(L("重说", "Redictate"), systemImage: "mic.fill")
                } onSubmit: { value in
                    applyDictatedAnswer(value, question: question)
                }
                .buttonStyle(BirdButtonStyle(compact: true))

                Button {
                    answers[step].text = ""
                    error = nil
                } label: {
                    Image(systemName: "trash")
                        .accessibilityLabel(L("清除这段回答", "Clear custom answer"))
                }
                .buttonStyle(BirdButtonStyle(destructive: true, compact: true))
                .frame(width: 48)
            }
        }
    }

    private var reviewContent: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(store.hostLabel + " · " + L("轻点某题可直接修改", "Tap any answer to edit"))
                .font(.caption2)
                .foregroundStyle(BirdTheme.muted)
                .fixedSize(horizontal: false, vertical: true)

            ForEach(form.questions.indices, id: \.self) { index in
                let question = form.questions[index]
                let selected = answers[index].selected.compactMap {
                    question.options.indices.contains($0) ? question.options[$0].label : nil
                }
                let custom = answers[index].text.trimmingCharacters(in: .whitespacesAndNewlines)
                let values = selected + (custom.isEmpty ? [] : [custom])

                Button {
                    step = index
                    review = false
                    error = nil
                } label: {
                    VStack(alignment: .leading, spacing: 5) {
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Text(form.questions.count > 1 ? L("第 \(index + 1) 题", "Question \(index + 1)") : L("已选答案", "Your answer"))
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(BirdTheme.mark)
                            Spacer(minLength: 4)
                            HStack(spacing: 2) {
                                Text(L("修改", "Edit"))
                                Image(systemName: "chevron.right")
                            }
                            .font(.caption2)
                            .foregroundStyle(BirdTheme.muted)
                        }
                        Text(question.prompt)
                            .font(.caption2)
                            .foregroundStyle(BirdTheme.muted)
                            .lineLimit(2)
                            .fixedSize(horizontal: false, vertical: true)
                        Text(values.isEmpty ? L("已跳过", "Skipped") : values.joined(separator: "、"))
                            .font(.body.weight(.medium))
                            .foregroundStyle(values.isEmpty ? BirdTheme.muted : BirdTheme.accent)
                            .fixedSize(horizontal: false, vertical: true)
                            .privacySensitive()
                    }
                }
                .buttonStyle(BirdCardButtonStyle())
            }

            if !store.reachable {
                BirdStatusPill(
                    text: L("iPhone 暂不可达 · 答案先存待发箱", "iPhone unavailable · saves to outbox"),
                    symbol: "tray.and.arrow.up",
                    color: BirdTheme.orange
                )
            }

            Button {
                if store.submitAnswers(answers, form: form, scope: scope) {
                    error = nil
                } else {
                    error = store.notice
                }
            } label: {
                Label(L("确认提交答案", "Submit answers"), systemImage: "checkmark.circle.fill")
            }
            .buttonStyle(BirdButtonStyle(prominent: true))
            .disabled(!canSubmit)

            Button {
                review = false
                step = max(0, form.questions.count - 1)
                error = nil
            } label: {
                Label(L("返回修改", "Edit answers"), systemImage: "pencil")
            }
            .buttonStyle(BirdButtonStyle(compact: true))
        }
    }
}

struct QuestionInboxView: View {
    @EnvironmentObject var store: WatchStore
    @Environment(\.isLuminanceReduced) private var dimmed
    @Environment(\.colorSchemeContrast) private var contrast

    var body: some View {
        List {
            ForEach(store.questions) { form in
                let conversation = store.conversations.first(where: { $0.id == form.conversationId })
                let submission = store.questionSubmission(form.id)
                NavigationLink { QuestionView(form: form) } label: {
                    VStack(alignment: .leading, spacing: 5) {
                        HStack(spacing: 5) {
                            Image(systemName: form.phoneOnlyReason != nil ? "iphone" : "questionmark.bubble.fill")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(submission?.state == .delivered ? BirdTheme.green : BirdTheme.orange)
                            Text(submission?.state.label ?? (form.phoneOnlyReason != nil ? L("需在手机回答", "Answer on iPhone") : L("等你回答", "Your answer needed")))
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(submission?.state == .delivered ? BirdTheme.green : BirdTheme.orange)
                                .lineLimit(1)
                            Spacer(minLength: 4)
                            if form.questions.count > 1 {
                                Text(L("\(form.questions.count) 题", "\(form.questions.count) Qs"))
                                    .font(.caption2).monospacedDigit().foregroundStyle(BirdTheme.mark)
                            }
                        }
                        Text(conversation?.title ?? "TaroBird")
                            .font(.headline)
                            .foregroundStyle(BirdTheme.accent)
                            .lineLimit(2)
                            .privacySensitive()
                        if let botName = conversation?.botName {
                            Text(botName)
                                .font(.caption2)
                                .foregroundStyle(BirdTheme.muted)
                        }
                    }
                    .padding(.vertical, 3)
                }
                .listRowBackground(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .fill(BirdTheme.surface)
                        .overlay {
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .strokeBorder(
                                    contrast == .increased ? BirdTheme.muted : BirdTheme.orange.opacity(0.35),
                                    lineWidth: 1
                                )
                        }
                )
            }
            if store.questions.isEmpty {
                BirdEmptyState(
                    symbol: "checkmark.circle",
                    title: L("没有待答问题", "No questions waiting"),
                    detail: L("新提问会在这里出现。", "New questions will appear here.")
                )
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets(top: 4, leading: 4, bottom: 4, trailing: 4))
            }
            Text(L("显示已同步的最多 12 条提问，完整内容在手机查看。", "Up to 12 synced questions. See all content on iPhone."))
                .font(.caption2)
                .foregroundStyle(BirdTheme.muted)
                .fixedSize(horizontal: false, vertical: true)
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets(top: 4, leading: 6, bottom: 6, trailing: 6))
        }
        .modifier(BirdWristPrivacy())
        .navigationTitle(dimmed ? "TaroBird" : L("助手提问", "Questions"))
        .toolbarTitleDisplayMode(.inline)
    }
}
