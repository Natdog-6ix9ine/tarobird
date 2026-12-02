import Foundation

/// Synthetic data only. Never enabled implicitly in production.
public enum Demo {
    public static func snapshot(now: Date = Date(), revision: Int = 1) -> WatchSnapshot {
        WatchSnapshot(scope: "demo-watch-v1", revision: revision, generatedAt: now, hostOnline: true, demo: true,
            conversations: [
                WatchConversation(id: "demo_daily", title: "今日安排", botName: "日常助手", preview: "三件重要的事，已为你整理好。",
                    unread: 1, state: .complete, updatedAt: now, messages: [
                        WatchMessage(id: "demo_m1", role: "user", text: "帮我整理今天的安排", createdAt: now.addingTimeInterval(-120)),
                        WatchMessage(id: "demo_m2", role: "bot", text: "上午确认产品方案，下午完成设计评审，晚上留一点时间阅读。详细清单已整理好，可在手机继续查看。", createdAt: now)
                    ]),
                WatchConversation(id: "demo_design", title: "新产品方案", botName: "设计助手", preview: "正在整理界面与交互建议…",
                    state: .working, updatedAt: now.addingTimeInterval(-60)),
                WatchConversation(id: "demo_research", title: "周末出行", botName: "研究助手", preview: "需要你在手机上确认目的地。",
                    state: .needsAttention, updatedAt: now.addingTimeInterval(-300), canSend: true)
            ], hostName: "演示工作室", questions: [question])
    }
    public static var question: WatchQuestionForm {
        WatchQuestionForm(id: "demo_question_1", conversationId: "demo_research", messageId: "demo_question_message", actionId: "demo_submit",
                          questions: [WatchQuestion(title: "周末出行", prompt: "这次更想去哪里？", options: [
                            QuestionOption(label: "去海边", detail: "轻松散步，看日落"),
                            QuestionOption(label: "去山里", detail: "徒步，呼吸新鲜空气")
                          ])])
    }
}
