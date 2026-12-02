import SwiftUI
import TaroBirdWatchCore

/// Search is local to the explicitly phone-authorized directory; never auto-sends to a sole match.
struct ConversationDirectory: View {
    var choosingRecipient = false
    @EnvironmentObject var store: WatchStore
    @Environment(\.isLuminanceReduced) private var dimmed
    @Environment(\.colorSchemeContrast) private var contrast
    @State private var query = ""
    @State private var onlyUnread = false

    private var unreadCount: Int {
        store.conversations.filter { $0.unread > 0 }.count
    }

    private var matches: [WatchConversation] {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return store.conversations.filter {
            (!choosingRecipient || $0.canSend) && (!onlyUnread || $0.unread > 0)
                && ConversationSearch.matches($0, query: term)
        }.sorted {
            let left = store.state.pinned.contains($0.id), right = store.state.pinned.contains($1.id)
            if left != right { return left }
            if $0.updatedAt != $1.updatedAt { return $0.updatedAt > $1.updatedAt }
            return $0.id < $1.id
        }
    }

    private func isDuplicate(_ item: WatchConversation) -> Bool {
        store.conversations.filter { $0.botName == item.botName && $0.title == item.title }.count > 1
    }

    var body: some View {
        List {
            if store.conversations.isEmpty {
                emptyDirectorySection
            } else {
                searchControlRow
                if !query.isEmpty || onlyUnread {
                    activeFilterRow
                }
                Section {
                    if store.snapshot?.isStale() == true {
                        BirdStatusPill(
                            text: L("内容过旧 · 显示上次同步的会话", "Stale · showing last synced list"),
                            symbol: "clock.badge.exclamationmark",
                            color: BirdTheme.orange
                        )
                        .listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets(top: 2, leading: 4, bottom: 4, trailing: 4))
                    }
                    if matches.isEmpty {
                        emptyMatchSection
                    }
                    ForEach(matches) { item in
                        let pinned = store.state.pinned.contains(item.id)
                        let duplicate = isDuplicate(item)
                        let hasDraft = !(store.state.drafts[item.id]?.text ?? "").isEmpty
                        let hasQuestion = store.questions.contains { $0.conversationId == item.id }
                        NavigationLink {
                            if choosingRecipient { ComposeView(conversation: item) }
                            else { ConversationView(id: item.id) }
                        } label: {
                            if choosingRecipient {
                                RecipientRow(
                                    conversation: item,
                                    duplicate: duplicate,
                                    pinned: pinned,
                                    hasDraft: hasDraft
                                )
                            } else {
                                ConversationRow(
                                    conversation: item,
                                    duplicate: duplicate,
                                    pinned: pinned,
                                    hasQuestion: hasQuestion,
                                    hasDraft: hasDraft
                                )
                            }
                        }
                        .listRowBackground(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .fill(BirdTheme.surface)
                                .overlay {
                                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                                        .strokeBorder(
                                            hasQuestion && !choosingRecipient
                                                ? BirdTheme.orange.opacity(0.45)
                                                : (contrast == .increased ? BirdTheme.muted : BirdTheme.hairline),
                                            lineWidth: 1
                                        )
                                }
                        )
                        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                            Button { store.togglePin(item.id) } label: {
                                Label(
                                    pinned ? L("取消置顶", "Unpin") : L("设为常用", "Pin conversation"),
                                    systemImage: pinned ? "pin.slash.fill" : "pin.fill"
                                )
                            }
                            .tint(BirdTheme.controlInk)
                        }
                    }
                } header: {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(store.hostLabel)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(BirdTheme.muted)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        Text("\(matches.count)")
                            .font(.caption2)
                            .monospacedDigit()
                            .foregroundStyle(BirdTheme.mark)
                    }
                    .textCase(nil)
                }

                footerSection
            }
        }
        .modifier(BirdWristPrivacy())
        .navigationTitle(dimmed ? "TaroBird" : (choosingRecipient ? L("发给谁", "Send to") : L("会话", "Conversations")))
        .toolbarTitleDisplayMode(.inline)
    }

    private var searchControlRow: some View {
        HStack(spacing: 6) {
            TextFieldLink(prompt: Text(L("说出 Bot 或会话名", "Say a bot or conversation name"))) {
                HStack(spacing: 6) {
                    Image(systemName: query.isEmpty ? "mic.fill" : "magnifyingglass")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(query.isEmpty ? BirdTheme.control : BirdTheme.accent)
                    Text(query.isEmpty ? L("语音查找", "Find by voice") : query)
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(BirdTheme.accent)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .background(BirdTheme.elevated, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                .overlay {
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .strokeBorder(contrast == .increased ? BirdTheme.muted : BirdTheme.hairlineStrong, lineWidth: 1)
                }
                .contentShape(Rectangle())
            } onSubmit: { query = $0 }
            .buttonStyle(.plain)

            if !choosingRecipient {
                Button { onlyUnread.toggle() } label: {
                    ZStack {
                        RoundedRectangle(cornerRadius: 18, style: .continuous)
                            .fill(onlyUnread ? BirdTheme.control : BirdTheme.elevated)
                            .overlay {
                                if !onlyUnread {
                                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                                        .strokeBorder(contrast == .increased ? BirdTheme.muted : BirdTheme.hairlineStrong, lineWidth: 1)
                                }
                            }
                        Image(systemName: onlyUnread ? "line.3.horizontal.decrease" : "line.3.horizontal.decrease")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(onlyUnread ? BirdTheme.controlInk : BirdTheme.accent)
                    }
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L("只看未读", "Unread only"))
                .accessibilityValue(onlyUnread ? L("开启，\(unreadCount) 个未读会话", "On, \(unreadCount) unread") : L("关闭", "Off"))
            }
        }
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets(top: 2, leading: 2, bottom: 2, trailing: 2))
    }

    private var activeFilterRow: some View {
        HStack(spacing: 6) {
            Text(
                [!query.isEmpty ? L("搜：\(query)", "Find: \(query)") : nil,
                 onlyUnread ? L("仅未读", "Unread") : nil]
                    .compactMap { $0 }
                    .joined(separator: " · ")
            )
            .font(.caption2)
            .foregroundStyle(BirdTheme.mark)
            .lineLimit(1)
            Spacer(minLength: 4)
            Button {
                query = ""
                onlyUnread = false
            } label: {
                Label(L("重置", "Reset"), systemImage: "xmark.circle.fill")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(BirdTheme.accent)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(BirdTheme.elevated, in: Capsule())
            }
            .buttonStyle(.plain)
        }
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets(top: 0, leading: 4, bottom: 2, trailing: 4))
    }

    @ViewBuilder private var emptyDirectorySection: some View {
        BirdEmptyState(
            symbol: "bubble.left.and.bubble.right",
            title: L("还没有同步会话", "No conversations synced"),
            detail: L("在 iPhone 开启 Apple Watch 同步，并选择想在手表使用的会话。", "Enable Apple Watch sync on iPhone and choose conversations there.")
        )
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets(top: 4, leading: 4, bottom: 4, trailing: 4))

        Button { store.refresh() } label: {
            if store.syncing {
                HStack(spacing: 6) {
                    ProgressView()
                    Text(L("正在同步…", "Syncing…"))
                }
            } else {
                Label(L("立即同步", "Sync now"), systemImage: "arrow.clockwise")
            }
        }
        .buttonStyle(BirdButtonStyle(prominent: true))
        .disabled(store.syncing)
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets(top: 2, leading: 2, bottom: 2, trailing: 2))

        NavigationLink { HelpView() } label: {
            Label(L("连接帮助", "Connection help"), systemImage: "questionmark.circle")
        }
        .buttonStyle(BirdButtonStyle())
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets(top: 2, leading: 2, bottom: 4, trailing: 2))
    }

    @ViewBuilder private var emptyMatchSection: some View {
        let noSendable = choosingRecipient && !store.conversations.contains(where: { $0.canSend })
        BirdEmptyState(
            symbol: noSendable ? "lock" : "magnifyingglass",
            title: noSendable ? L("没有可回复的会话", "No replyable chats") : L("没有找到会话", "No matching conversation"),
            detail: noSendable
                ? L("当前同步的会话都为只读。请在 iPhone 确认会话权限。", "Synced conversations are read-only. Check permissions on iPhone.")
                : L("试试 Bot 名称、关闭未读筛选，或在 iPhone 添加会话。", "Try the bot name, clear filters, or add conversations on iPhone.")
        )
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets(top: 4, leading: 4, bottom: 4, trailing: 4))

        if !query.isEmpty || onlyUnread {
            Button {
                query = ""
                onlyUnread = false
            } label: {
                Label(L("显示全部会话", "Show all conversations"), systemImage: "arrow.uturn.backward")
            }
            .buttonStyle(BirdButtonStyle())
            .listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets(top: 2, leading: 2, bottom: 4, trailing: 2))
        }
    }

    @ViewBuilder private var footerSection: some View {
        Text(L("仅查找手机授权同步的会话。", "Searches only conversations enabled on iPhone."))
            .font(.caption2)
            .foregroundStyle(BirdTheme.muted)
            .fixedSize(horizontal: false, vertical: true)
            .listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets(top: 4, leading: 6, bottom: 2, trailing: 6))

        Button { store.refresh() } label: {
            if store.syncing {
                HStack(spacing: 6) {
                    ProgressView()
                    Text(L("正在同步…", "Syncing…"))
                }
            } else {
                Label(L("立即同步", "Sync now"), systemImage: "arrow.clockwise")
            }
        }
        .buttonStyle(BirdButtonStyle(compact: true))
        .disabled(store.syncing)
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets(top: 2, leading: 2, bottom: 6, trailing: 2))
    }
}

/// Recipient selection prioritizes identity, disambiguation, and draft awareness over unread badges.
private struct RecipientRow: View {
    let conversation: WatchConversation
    let duplicate: Bool
    let pinned: Bool
    let hasDraft: Bool
    @EnvironmentObject var store: WatchStore
    @Environment(\.isLuminanceReduced) private var dimmed

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 5) {
                if pinned {
                    Image(systemName: "pin.fill")
                        .font(.caption2)
                        .foregroundStyle(BirdTheme.mark)
                        .accessibilityLabel(L("常用", "Pinned"))
                }
                Text(conversation.botName)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(BirdTheme.mark)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if hasDraft {
                    Text(L("草稿", "Draft"))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(BirdTheme.orange)
                }
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(BirdTheme.muted)
                    .accessibilityHidden(true)
            }
            Text(conversation.title)
                .font(.headline)
                .foregroundStyle(BirdTheme.accent)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
                .privacySensitive()
            if duplicate {
                HStack(alignment: .top, spacing: 4) {
                    Image(systemName: "clock")
                        .font(.caption2.weight(.semibold))
                        .padding(.top, 2)
                        .accessibilityHidden(true)
                    Text(conversation.duplicateDisambiguationLabel)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .font(.caption2.weight(.medium))
                .foregroundStyle(BirdTheme.orange)
                .monospacedDigit()
                if !dimmed && !store.hidePreview && !conversation.preview.isEmpty {
                    Text(conversation.preview)
                        .font(.caption2)
                        .foregroundStyle(BirdTheme.muted)
                        .lineLimit(2)
                        .privacySensitive()
                } else if store.hidePreview {
                    Text(L("选后可先看聊天内容", "Check messages after selecting"))
                        .font(.caption2)
                        .foregroundStyle(BirdTheme.muted)
                }
            }
        }
        .padding(.vertical, 4)
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}
