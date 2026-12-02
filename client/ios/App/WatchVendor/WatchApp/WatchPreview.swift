#if DEBUG
import SwiftUI
import TaroBirdWatchCore

/// Isolated synthetic scenes for CI screenshots. Entire file is absent in Release.
enum WatchPreview {
    static var enabled: Bool { ProcessInfo.processInfo.arguments.contains("--ui-demo") }
    static func argument(_ key: String) -> String? {
        let args = ProcessInfo.processInfo.arguments
        guard let index = args.firstIndex(of: key), args.indices.contains(index + 1) else { return nil }
        return args[index + 1]
    }
    static var screen: String { argument("--ui-screen") ?? "home" }
    static var large: Bool { argument("--ui-type") == "accessibility3" }
    static var dimmed: Bool { screen == "dimmed" || screen.hasSuffix("-dimmed") }
    static var snapshot: WatchSnapshot {
        var value = Demo.snapshot()
        // Short examples make both sides of the dialogue visible in one capture.
        value.conversations[0].messages[0].text = L("今天先做什么？", "What comes first today?")
        value.conversations[0].messages[1].text = L("先确认产品方案。下午的设计评审也已为你安排好。", "Start with the product plan. Your design review is ready for this afternoon.")
        if screen == "empty" { value.conversations = []; value.questions = [] }
        if screen == "setup" { value.enabled = false; value.conversations = []; value.questions = [] }
        if screen == "offline" { value.generatedAt = Date().addingTimeInterval(-600) }
        if screen == "review-offline" {
            value.generatedAt = Date().addingTimeInterval(-600)
            value.hostOnline = false
        }
        if screen == "home-failed" {
            value.questions = []
            value.conversations[1].state = .failed
            value.conversations[1].preview = L("上次同步失败，请在手机查看报错详情。", "Last task failed. Check details on iPhone.")
        }
        if screen == "home-caughtup" {
            value.questions = []
            for i in value.conversations.indices { value.conversations[i].state = .complete }
        }
        if screen == "conversations-long" {
            let now = Date()
            let bots = [
                L("日常助手", "Daily assistant"),
                L("设计助手", "Design assistant"),
                L("研究助手", "Research assistant"),
                L("工程助手", "Code assistant")
            ]
            let titles = [
                L("今日安排", "Today"),
                L("新产品方案", "Product plan"),
                L("周末出行", "Weekend plans"),
                L("迭代评审清单", "Sprint checklist"),
                L("接口联调记录", "API integration"),
                L("发布前核对", "Release check"),
                L("用户反馈整理", "User feedback"),
                L("性能压测报告", "Perf report"),
                L("周报草稿", "Weekly draft"),
                L("文档同步进度", "Doc sync"),
                L("安全扫描复核", "Security review"),
                L("下周日程确认", "Next week plan")
            ]
            let states: [RunState] = [.complete, .working, .needsAttention, .idle, .failed, .complete]
            value.conversations = (0..<12).map { index in
                WatchConversation(
                    id: String(format: "demo_long_%02d_%04x", index + 1, 0x4a10 + index),
                    title: titles[index],
                    botName: bots[index % bots.count],
                    preview: L("第 \(index + 1) 条同步会话摘要，用于长列表滚动验证。", "Synced summary #\(index + 1) for long-list scroll check."),
                    unread: index % 3 == 0 ? (index / 3 + 1) : 0,
                    state: states[index % states.count],
                    updatedAt: now.addingTimeInterval(Double(-index * 180)),
                    canSend: true,
                    messages: [
                        WatchMessage(
                            id: "demo_long_msg_\(index)",
                            role: "bot",
                            text: L("这是第 \(index + 1) 个会话的最近消息。", "Latest message in conversation #\(index + 1)."),
                            createdAt: now.addingTimeInterval(Double(-index * 180))
                        )
                    ]
                )
            }
            value.questions = [WatchQuestionForm(
                id: "demo_long_q1",
                conversationId: value.conversations[2].id,
                messageId: "demo_long_qm1",
                actionId: "demo_submit",
                questions: Demo.question.questions
            )]
        }
        if screen == "picker-duplicates" || screen == "compose-duplicate" {
            value.conversations[1].botName = value.conversations[0].botName
            value.conversations[1].title = value.conversations[0].title
            value.conversations[1].updatedAt = Date().addingTimeInterval(-86400)
        }
        if screen.hasPrefix("rich-") {
            value.questions = []
            value.conversations[0].title = L("产品方案", "Product plan")
            value.conversations[0].botName = L("设计助手", "Design assistant")
            value.conversations[0].state = .complete
            let text: String
            switch screen {
            case "rich-table-long": text = L("| 事项 | 说明 |\n| --- | --- |\n| 语音流程验收 | 核对识别文字与接收会话，确认后再发送。 |\n| 后续安排 | |", "| Task | Notes |\n| --- | --- |\n| Voice flow review | Check the transcript and recipient before confirming the message. |\n| Next steps | |")
            case "rich-table", "rich-table-dimmed": text = L("| 事项 | 时间 | 状态 |\n| --- | --- | --- |\n| 产品评审 | 14:30 | 待确认 |\n| 界面验收 | 16:00 | 已安排 |", "| Task | Time | Status |\n| --- | --- | --- |\n| Product review | 14:30 | To confirm |\n| UI review | 16:00 | Scheduled |")
            case "rich-code": text = "```swift\nlet message = \"Hello, TaroBird\"\nprint(message)\n```\n" + L("完整代码和文件可在手机查看。", "Read the full code and files on iPhone.")
            case "rich-more": text = L("方案已整理好，完整内容请在手机查看。", "The plan is ready. Continue on iPhone for the full content.")
            case "rich-attachment-only": text = ""
            case "rich-error": text = L("正在整理你的行程方案，包含三家备选酒店和路线对比", "Preparing your trip options including three hotels")
            default: text = L("## 今天先做这两件事\n先确认 **产品方案**，再安排评审。\n\n- [x] 核对语音发送流程\n- [ ] 检查小屏幕可读性\n\n> 先看清楚，再确认发送。\n\n[查看设计说明](https://example.com/design)", "## Two priorities today\nConfirm the **product plan**, then schedule the review.\n\n- [x] Check voice messaging\n- [ ] Check small-screen readability\n\n> Review before sending.\n\n[Design notes](https://example.com/design)")
            }
            value.conversations[0].messages = [WatchMessage(
                id: "demo_rich",
                role: "bot",
                text: text,
                createdAt: Date(),
                truncated: screen == "rich-more" ? true : nil,
                attachmentCount: (screen == "rich-more" || screen == "rich-attachment-only") ? 2 : nil,
                hasAdditionalContent: screen == "rich-more" ? true : nil,
                status: screen == "rich-more" ? "streaming" : screen == "rich-error" ? "error" : "complete"
            )]
        }
        if screen == "question-multi" || screen == "question-multi-review" {
            value.questions![0].questions[0].multiple = true
            value.questions![0].questions[0].minimum = 1
            value.questions![0].questions[0].maximum = 2
            value.questions![0].questions.append(WatchQuestion(title: L("补充想法", "Extra notes"), prompt: L("还有什么偏好吗？", "Any other preferences?"), required: false))
        }
        if screen == "question-text" {
            value.questions![0].questions[0].options = []
        }
        if screen == "question-phone" {
            value.questions![0].questions = []
            value.questions![0].phoneOnlyReason = "这个问题包含选项预览，请在手机完整查看并回答。"
        }
        if ["question-delivered", "question-phone-accepted", "question-rejected-closed", "question-changed"].contains(screen) {
            value.questions = []
        }
        if screen != "conversations-long", Locale.preferredLanguages.first?.hasPrefix("en") == true {
            let names = [("Today", "Daily assistant"), ("Product plan", "Design assistant"), ("Weekend plans", "Research assistant")]
            for i in value.conversations.indices where i < names.count {
                value.conversations[i].title = names[i].0
                value.conversations[i].botName = names[i].1
                value.conversations[i].preview = "Open on iPhone for the full conversation."
            }
        }
        return value
    }
}

struct WatchPreviewRoot: View {
    @EnvironmentObject var store: WatchStore
    var deepLinkNonce = 0
    @ViewBuilder private var content: some View {
        switch WatchPreview.screen {
        case "detail", "dimmed", "rich-text", "rich-table", "rich-table-long", "rich-table-dimmed", "rich-code", "rich-more", "rich-attachment-only", "rich-error":
            NavigationStack { ConversationView(id: "demo_daily") }
        case "picker", "picker-duplicates":
            NavigationStack { ConversationPicker() }
        case "compose", "compose-review", "compose-dimmed", "compose-duplicate":
            NavigationStack { ComposeView(conversation: store.conversations[0]) }
        case "question", "question-review", "question-multi", "question-multi-review", "question-text", "question-phone", "question-dimmed":
            NavigationStack { QuestionView(form: store.questions[0]) }
        case "question-delivered", "question-phone-accepted", "question-rejected-closed", "question-changed":
            NavigationStack { QuestionView(form: Demo.question) }
        case "question-inbox":
            NavigationStack { QuestionInboxView() }
        case "review", "review-dimmed", "review-offline":
            NavigationStack {
                MessageReviewView(
                    conversation: store.conversations[0],
                    text: L("帮我整理今天的安排，下午两点前发我要点清单。", "Please organize my day and send a summary before 2 PM."),
                    isDuplicate: false,
                    canSend: true,
                    send: {},
                    edit: {}
                )
                .navigationTitle(L("检查消息", "Review"))
                .toolbarTitleDisplayMode(.inline)
            }
        case "outbox", "outbox-dimmed":
            NavigationStack { OutboxView() }
        case "help":
            NavigationStack { HelpView() }
        case "empty":
            NavigationStack { InboxView() }
        default:
            RootView(deepLinkNonce: deepLinkNonce)
        }
    }
    var body: some View {
        content
            .dynamicTypeSize(WatchPreview.large ? .accessibility3 : .large)
            .environment(\.isLuminanceReduced, WatchPreview.dimmed)
    }
}
#endif
