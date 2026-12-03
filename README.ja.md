<p align="center">
  <img src="assets/tarobot-cover-ja.png" width="100%" alt="TaroBird — あなたのエージェントに、会話ひとつで。">
</p>

<h3 align="center">メッセージアプリのように使える、オープンソースの ADE。<br>コンピュータ上の AI エージェントと、デスクトップからもスマートフォンからもチャットできます。開発者にも一般のユーザーにも向けて作られています。</h3>

<p align="center">
  Codex · Claude Code · Kimi Code · DeepSeek Harness · Antigravity · Pi · oh-my-pi (omp)
</p>

<p align="center">
  <a href="https://github.com/cloveric/tarobird/releases/latest"><b>ダウンロード</b></a> &nbsp;·&nbsp;
  <a href="https://apps.apple.com/app/tarobird/id6828071641"><b>iOS App Store</b></a> &nbsp;·&nbsp;
  <a href="https://play.google.com/store/apps/details?id=com.tarobot.client"><b>Android · Google Play</b></a> &nbsp;·&nbsp;
  <a href="https://testflight.apple.com/join/ByFWEfFW"><b>iOS TestFlight ベータ</b></a> &nbsp;·&nbsp;
  <a href="docs/client/web-client.md"><b>Web 版</b></a> &nbsp;·&nbsp;
  <a href="#クイックスタート"><b>クイックスタート</b></a> &nbsp;·&nbsp;
  <a href="#connection-options">接続方法</a> &nbsp;·&nbsp;
  <a href="docs/details.md">詳細</a> &nbsp;·&nbsp;
  <a href="#よくある質問">よくある質問</a> &nbsp;·&nbsp;
  <a href="docs/README.en.md">ドキュメント</a> &nbsp;·&nbsp;
  <a href="README.zh-CN.md">中文</a> &nbsp;·&nbsp;
  <a href="README.md">English</a>
</p>

https://github.com/user-attachments/assets/9094aeb3-5961-46d7-af24-08bd5457dc59

<p align="center"><sub>6 分の日本語解説動画 · <a href="https://youtu.be/gLdCBztz5c4">YouTube で見る</a> · <a href="assets/product/demo-ja.gif">アニメーション版</a></sub></p>

TaroBird は、チャットアプリ（IM）のようなオープンソース・セルフホスト型の ADE（agentic development environment、エージェント開発環境）です。Codex、Claude Code、DeepSeek などのターミナルエージェントに対応し、すぐに使い始められます。コンピュータのタスクはスマホでいつでも引き継げ、席を離れていても、タスクの依頼、進み具合の確認、結果の受け取りができます。Bot、会話、ファイルはすべて自分のホストに保存されます。

<table>
  <tr>
    <td width="33%" valign="top"><b>ネイティブエンジン</b><br>公式 CLI をそのまま実行し、各エンジン本来のエージェント機能を活かします。</td>
    <td width="33%" valign="top"><b>デスクトップとスマートフォン</b><br>macOS、Windows、モバイルで同じ Bot と会話を共有するので、どこでも作業を続けられます。</td>
    <td width="33%" valign="top"><b>マルチホストネットワーク</b><br>各コンピュータが自分の Bot を連れて、あなたのプライベートネットワークに参加します。</td>
  </tr>
  <tr>
    <td valign="top"><b>エージェント同士の対話</b><br>Bot 同士がメッセージを送り合い、作業を任せ、返信します。1 台のコンピュータ内でも、複数のコンピュータ間でも可能です。</td>
    <td valign="top"><b>グループと共同作業</b><br>トピック付きの複数 Bot グループ（ホストをまたいでも可）に加え、Agent Bus によるビジュアルワークフローも使えます。</td>
    <td valign="top"><b>「全体」と ADHD</b><br>すべての会話をホストと状態ごとに一覧したり、最大 12 件を並べて表示したりできます。</td>
  </tr>
</table>

<h3 align="center">デスクトップ</h3>
<p align="center">macOS · Windows<br>Bot ごと、会話ごとに作業を整理し、各実行の詳細を確認して、返信やファイルをレビューできます。</p>

<p align="center">
  <a href="assets/product/desktop-ja.png"><img src="assets/product/workspace-ja.png" width="100%" alt="デスクトップ：モノクロとウォームグレーの TaroBird ウィンドウ。7 つの Bot、添付ファイル、表形式の返信"></a>
</p>

<h3 align="center">モバイル</h3>
<p align="center">コンピュータで始めて、スマートフォンで続ける。<br>同じ会話の中で、返信を読み、質問に答え、ファイルを受け取れます。</p>

<p align="center">
  <a href="assets/product/phone-pair-ja.png"><img src="assets/product/phone-pair-ja.png" width="100%" alt="モバイル：受信箱とチャット画面を同じスマートフォンのフレームで並べて表示。元の縦横比を維持"></a>
</p>
<p align="center"><sub><a href="assets/product/mobile-ja.png">受信箱の原寸画像</a> · <a href="assets/product/mobile-chat-ja.png">チャットの原寸画像</a></sub></p>

<a id="bot-network"></a>
<a id="agents-together"></a>
<h2 align="center">エージェントの連携 · 1 台のコンピュータ内でも、複数のコンピュータ間でも</h2>
<p align="center">Bot はあなたが話しかけるだけの相手ではありません。互いに助けを求め、作業を引き継ぎ、結果を返すことができます。<br>同じコンピュータ上で動いていても、プライベートネットワーク内の別々のコンピュータで動いていても同じです。</p>

<p align="center">
  <a href="assets/product/agent-network-ja.png"><img src="assets/product/agent-network-ja.png" width="100%" alt="Bot の連携方法：1 台のコンピュータ内では、Bot 同士がメッセージを送り合い、グループを共有し、Agent Bus のワークフローを実行し、Superagent のチケットを引き受ける。複数のコンピュータ間では、許可された Bot がタスク、ファイル、結果をやり取りし、クロスホストグループに参加し、Superagent から委任された作業を受け取る"></a>
</p>
<p align="center"><sub>メッセージの経路を示した図で、実際の実行画面ではありません · 2 つの Bot 間のどの方向にも、あなたの許可が必要です</sub></p>

<h3 align="center">1 台のコンピュータ内で</h3>

<p align="center">
  <a href="assets/product/agent-local-demo-ja.gif"><img src="assets/product/agent-local-demo-ja.gif" width="100%" alt="同一ホストのデモ：調整役の Bot が同じコンピュータ上のレビュー Bot に下書きの確認を依頼する。会話ワークスペースの「Bot 通信」タブに、依頼内容、配信状況、返ってきた結果が表示される"></a>
</p>
<p align="center"><sub>実際の UI とデモデータ。返信は例示であり、モデルによる実行結果ではありません</sub></p>

- **別の Bot に頼む。** 「この下書きをレビュー Bot に確認してもらって」のように、同僚を呼ぶよう Bot に伝えます。依頼と回答はメッセージとしてやり取りされ、依頼した Bot はその結果を受けて作業を続けます。
- **コンピュータ全体をワンクリックで。** 権限は方向ごとに設定します。会話ワークスペースの **Bot 通信** タブでは、このホスト上のすべての Bot が互いにメッセージを送れるよう一度に許可できます。個々の方向は **設定 → Bot メッセージ権限** で取り消せます。
- **すべてのやり取りを確認。** 同じタブに、各 Bot が依頼した内容、返ってきた結果、他の Bot からの依頼、それぞれの配信状態が一覧表示されるので、見えないところで何かが起きることはありません。
- **ほかの連携方法も。** 複数の Bot を[グループ](#group-chats)にまとめる、[Agent Bus](#agent-bus-workspace) でビジュアルワークフローを定義する、あるいは [Superagent](#chancellor) に目標を渡して他の Bot 向けのチケットに分割させることもできます。

<h3 align="center">複数のコンピュータ間で</h3>

<p align="center">
  <a href="assets/product/agent-cross-host-demo-ja.gif"><img src="assets/product/agent-cross-host-demo-ja.gif" width="100%" alt="クロスホストのデモ：2 台のコンピュータの Bot が参加するグループ会話。質問が両方のホストに届き、それぞれのホストから返信が届く。各返信には送信元のホストが表示される"></a>
</p>
<p align="center"><sub>使い捨てのホスト 2 台とデモデータを使った実際の UI。返信は例示であり、モデルによる実行結果ではありません</sub></p>

> 「Windows の Bot にこの変更のビルドとテストを、サーバーの Bot にデータ分析を頼んで。それぞれのレポートとファイルをここに集めて。」

- **1 つの Bot で複数のマシンを調整。** 1 つのタスクの中で、どの部分をどのホストに任せるかを Bot に伝えます。Bot は返信を集めて結果をまとめます。受け取った各 Bot は、自分のホスト上で自分のエンジンと権限を使って作業します。
- **クロスホストグループ。** 1.7.0 から、グループに他のホストの Bot を加えられます。質問と返信はホスト間で署名され、オフラインのホストはメッセージを黙って失う代わりにその状態が表示され、遅れて届いた返信もグループに届きます。
- **Superagent の作業を委任。** 1.7.0 から、Superagent は受信側ホストの所有者の承認を得たうえで、許可されたホストにチケットを渡せます。
- **ネットワークに参加してから、方向ごとに許可。** 別のコンピュータは **設定 → ネットワークと接続 → マイネットワーク** で接続します。参加しただけではメッセージは許可されません。受信側ホストの所有者が **Bot メッセージ権限** の **クロスホスト** タブで方向ごとに許可または取り消します。引き渡したファイルは受信側ホストにコピーされ、ワークスペースが統合されることはありません。

<p align="center">
  <a href="assets/product/bot-permissions-ja.png"><img src="assets/product/bot-permissions-ja.png" width="85%" alt="実際のクロスホストメッセージ権限の設定：Studio Mac のコーディネーターに、Build PC の「ビルドとテスト」Bot への連絡が許可されている。受信側の所有者はこの許可を取り消せる。"></a>
</p>
<p align="center"><sub>使い捨てのホストと架空のデータによる、実際の設定と署名付きの許可。モデルは実行していません · <a href="docs/details.md#bot-to-bot-tasks-across-hosts">CLI での許可</a>も利用できます</sub></p>

Agent Bus のワークフローは引き続き 1 台のホスト内で実行されます。ホストをまたぐ作業には、Bot 間の直接メッセージ、クロスホストグループ、Superagent の委任を使います。[権限と復旧](docs/client/cross-host-message-permissions.md) · [ネットワーク設定](docs/details.md#private-network) · [コマンドと配信保証](docs/details.md#bot-to-bot-tasks-across-hosts)

<a id="adhd-workspace"></a>
<h3 align="center">ADHD · 並列会話ワークスペース</h3>
<p align="center">複数の Bot との会話を同時に表示し、それぞれを独立して進められます。<br>「Bot 別 / チャット別」の横にある ADHD に切り替え、ボードに置くチャットを選びます。</p>

<p align="center">
  <a href="assets/product/adhd-ja.png"><img src="assets/product/adhd-demo-ja.gif" width="100%" alt="ADHD のデモ：2 つのペインから始め、会話リストでさらに 2 つの会話にチェックを入れて 3 つ目と 4 つ目のペインを追加する。Codex のローンチ計画のペインを拡大した後、ボードは 4 ペイン表示に戻る"></a>
</p>
<p align="center"><sub>デスクトップ専用 · macOS / Windows · 実際の画面をデモデータで録画 · <a href="assets/product/adhd-ja.png">原寸画像</a></sub></p>

- **並行して作業。** ホストをまたいで最大 12 件のチャットを選べます。各ペインはそれぞれのメッセージ、下書き、入力欄を保持します。ペインを外しても会話は閉じず、実行中のタスクも止まりません。
- **柔軟なレイアウト。** 自動レイアウトまたは 2〜6 列を選べ、サイドバーの幅を変えたり、ペインを並べ替えたり、1 つを拡大して集中したりできます。ADHD の文字サイズは 11〜16 px で調整できます。
- **その場で操作。** 質問、返信、ファイルはそれぞれの会話の中で扱われ、ボードのレイアウトはこのデバイスに保存されます。

<a id="overview"></a>
<h3 align="center">全体 · すべての会話をホストと状態ごとに</h3>
<p align="center">リストを「全体」に切り替えると、すべての会話がアバターで表示され、ホストごとに「作業中」「完了・未読」「待機中」に分類されます。<br>Bot が作業を始めたり終えたりすると、タイルは別のグループへ移動します。どのグループも折りたためるほか、全体表示をメインエリアに広げることもできます。</p>

<p align="center">
  <a href="assets/product/overview-ja.png"><img src="assets/product/overview-demo-ja.gif" width="100%" alt="「全体」のデモ：2 台のホストの約 40 件の会話がアバターで「作業中」「完了・未読」「待機中」に並びます。Bot が作業を始めるとタイルが「作業中」へ、返信が完了すると「完了・未読」へ移り、サイドバーで「待機中」を折りたたみ、メインエリアに広げるとすべてのグループが表示されます"></a>
</p>
<p align="center"><sub>デスクトップ · 実際の UI とデモデータ · タイルを開くと、そのホスト上の会話が開きます</sub></p>

<a id="agent-bus-workspace"></a>
<h3 align="center">Agent Bus · 複数 Bot によるビジュアルな共同作業</h3>
<p align="center">各ステップにタスクを割り当て、Bot 間で作業がどう受け渡されるかを確認できます。<br>サイドバーから保存済みの Bus を開くと、メンバーの会話をワークフローと並べて表示できます。</p>

<p align="center">
  <a href="assets/product/agent-bus-ja.png"><img src="assets/product/agent-bus-demo-ja.gif" width="100%" alt="Agent Bus のデモ：保存済みの「プロダクト概要」ワークフローと 3 つのメンバーペイン。「設定」タブに各ステップの Bot とタスクが表示され、続いて「実行」タブで、Codex が調整し、Kimi のステップが完了し、Claude が概要を書いている様子が表示される"></a>
</p>
<p align="center"><sub>デスクトップ専用 · macOS / Windows · 実際の画面、デモデータ、模擬的な実行状態 · <a href="assets/product/agent-bus-ja.png">ワークフローの原寸画像</a> · <a href="assets/product/agent-bus-setup-ja.png">メンバー設定</a></sub></p>

- **ワークフローを編成。** 「単一委譲」「並列クエリ」「直列ステップ」「回答後に検証」「リサーチチーム」から方式を選び、各ステップを Bot と結果を記録する会話に結び付けて、それぞれに専用のタスクを設定します。
- **進捗がひと目でわかる。** フロー図に各ステップの状態が、ペインにその出力が表示されます。保存した Bus は再利用でき、パネルを閉じても実行中の共同作業は止まりません。
- **1 台のホスト内で実行。** メンバーは独立したセッションで作業し、結果を紐付けられた会話に記録します。[設計と運用](docs/client/agent-bus-workspace-2026-10-18.md) · [ステップごとのタスク](docs/client/agent-bus-stage-tasks-2026-10-19.md)

<p align="center"><sub>実際の UI とデモデータ · <a href="assets/product/README.md">スクリーンショットの出典</a> · <a href="docs/client/adhd-board-2026-10-17.md">ADHD の設計と検証</a></sub></p>

<a id="group-chats"></a>
<h3 align="center">グループとトピック · Bot をひとつの会話に集める</h3>
<p align="center">リサーチ、執筆、レビューの Bot をひとつのグループに入れて、同じ課題に一緒に取り組ませます。<br>グループにはデスクトップからもスマートフォンからも参加でき、プロジェクトや課題ごとにトピックを分けて整理できます。</p>

<p align="center">
  <a href="assets/product/feature-groups-ja.png"><img src="assets/product/feature-groups-ja.png" width="100%" alt="Codex、Claude、Kimi が参加する「プロダクトレビュー」グループ。ラウンドテーブルのモードバー、トピックメニュー、各 Bot の返信"></a>
</p>
<p align="center"><sub>実際の UI とデモデータ。返信は例示であり、モデルによる実行結果ではありません · 1.7.0 からは他のホストのメンバーも参加できます · <a href="assets/product/feature-group-modes-ja.png">ディスカッション設定</a> · <a href="docs/client/group-discussion-2026-10-20.md">グループガイド</a></sub></p>

- **返信する Bot を選ぶ。** 通常のグループチャットでは、答えてほしい Bot を選択するか @ でメンションします。「並列返信」に切り替えると、全員がそれぞれ独立して回答します。
- **トピックを分ける。** グループ内に、プロジェクトや課題ごとのトピックを作成できます。トピックはグループと同じメンバーを使い、それぞれ独自の会話履歴を保持します。
- **ディスカッション方式を選ぶ。** 「グループチャット」「指定 Bot 返信」（既定では 1 人のメンバーが返信）「並列返信」「ラウンドテーブル」「独立レビュー」から選べます。自動ディスカッションでは応答順序とラウンド数の上限を設定でき、ディスカッションの一時停止、再開、終了も操作できます。

<a id="conversation-features"></a>
<h3 align="center">議論、可視化、レビュー</h3>
<p align="center">グループディスカッション、インタラクティブな返信、変更のレビュー、音声文字起こし。</p>

<p align="center">
  <a href="assets/product/features-ja.png"><img src="assets/product/features-ja.png" width="100%" alt="TaroBird の 4 つの機能：グループディスカッションに参加する Codex、Claude、Kimi。日付フィルタ付きの納品チャート。レビューコメント付きの記録されたコード変更。ローカル、クラウド、自動の音声文字起こし設定"></a>
</p>
<p align="center"><sub>原寸画像：<a href="assets/product/feature-groups-ja.png">グループチャット</a> · <a href="assets/product/feature-group-modes-ja.png">ディスカッション方式</a> · <a href="assets/product/feature-visual-ja.png">インタラクティブレポート</a> · <a href="assets/product/feature-changes-ja.png">この実行での変更</a> · <a href="assets/product/feature-voice-ja.png">音声設定</a></sub></p>

- **インタラクティブな返信。** Bot は返信の中にグラフ、タイムライン、フィルタを直接表示でき、拡大表示や履歴の閲覧にも対応しています。[インタラクティブな返信](docs/client/inline-widgets-2026-10-22.md)
- **変更のレビュー。** 各返信で編集されたファイルを順に確認できます。デスクトップでは行にコメントを付けて Bot に送り返せます。[記録された変更](docs/client/run-diff-2026-10-20.md)
- **音声文字起こし。** ホストごとに「すべてローカル」「すべてクラウド」「長さに応じて自動選択」から選べます。[音声設定](docs/client/voice-transcription-settings-2026-10-21.md)

<a id="workbench"></a>
<a id="workspace-rail"></a>
<h3 align="center">会話ワークスペース · 環境、タスク、ファイル、Bot メッセージ</h3>
<p align="center">どの会話でも横にワークスペースを開けば、その Bot が何を使い、何に取り組んでいるかがわかります。<br>タブは 3 つ：「概要」（確認待ち、環境とコンテキスト、タスク、成果物と変更）、「Bot 通信」、「ファイル」です。</p>

<p align="center">
  <a href="assets/product/workspace-rail-ja.png"><img src="assets/product/workspace-rail-ja.png" width="100%" alt="チャットの横に開いた会話ワークスペース：ホスト、Bot、モデル、接続、コンテキストと利用枠のバーを表示する「概要」タブ。このターンで編集されたファイルと追加・削除された行数を表示する「ファイル」タブ"></a>
</p>
<p align="center"><sub>デスクトップ · 実際の UI とデモデータ</sub></p>

- **環境とコンテキスト。** ホスト、Bot、モデル、接続に加え、コンテキストの残量と、このアカウントについてエンジン自身が報告する利用枠を表示します。
- **タスク。** いま返信中のもの、キューに入っているもの、実行中のバックグラウンドヘルパー、そしてあなたの承認を待っている項目を表示します。
- **ファイルと変更。** 「ファイル」タブでは、各返信で変更されたファイルと追加・削除された行数を、会話のファイルや Workbench の項目と並べて表示します。
- **エンジンごとのモデル利用枠。** 設定ではエンジンごとに 1 行で、そのエンジンの Bot の中で最も残りの少ない利用枠を表示し、その値の元になっているアカウントを開けます。

<h3 align="center">Workbench · 資料と制作物をチャットの横に</h3>
<p align="center">Web 閲覧、ホワイトボード、Markdown メモ、プレゼンテーションをひとつのワークスペースで扱え、<a href="#plugins">プラグインマーケット</a>から機能を追加することもできます。<br>会話ごとに専用の Workbench があり、サイドパネルに表示することも、メインエリアに広げることもできます。</p>

<a id="workbench-browser"></a>
<h3 align="center">ブラウザ · App 内で Web ページを開く</h3>
<p align="center">会話の Workbench で Web ページを開くと、その会話の Bot が許可された範囲でページを確認・操作できます。<br>ページツールには、検索、拡大縮小、サイズプレビュー、PDF として印刷、スクリーンショット、ダウンロードがあります。</p>

<p align="center">
  <a href="assets/product/workbench-browser-ja.png"><img src="assets/product/browser-demo-ja.gif" width="100%" alt="Web 閲覧のデモ：Workbench で Field Guide を開き、操作を引き継いでジャーナルをスクロールし、リンクから記事に移動して読み進める"></a>
</p>
<p align="center"><sub>デスクトップ App 専用 · 実際の UI とデモデータ · <a href="docs/client/browser-page-tools-2026-10-31.md">ページツール</a></sub></p>

<a id="workbench-whiteboard-notes"></a>
<h3 align="center">ホワイトボードとメモ · アイデアを描き、決定を残す</h3>
<p align="center">ホワイトボードに図形、テキスト、コネクタ、画像を配置し、プレビューと自動保存に対応した Markdown メモを書けます。<br>あなたの編集も Bot の編集も、同じバージョン履歴と取り消し操作を共有します。</p>

<p align="center">
  <a href="assets/product/workbench-whiteboard-ja.png"><img src="assets/product/workbench-whiteboard-framed-ja.png" width="100%" alt="会話のメインエリアに広げたホワイトボード：タイトルと、リサーチ、制作、レビューの 3 つのつながったボックス。描画ツール、「元に戻す」「エクスポート」「Bot に送信」"></a>
</p>
<p align="center">
  <a href="assets/product/workbench-notes-ja.png"><img src="assets/product/workbench-notes-framed-ja.png" width="100%" alt="会話のメインエリアに広げた Markdown メモ。見出し、チェックリスト、決定事項を含む編集モードで、このデバイスに保存済み"></a>
</p>
<p align="center"><sub>実際の UI とデモデータ · ホワイトボードは Excalidraw · メモは Vditor · <a href="docs/client/conversation-workbench-2026-10-30.md">Workbench ガイド</a></sub></p>

<a id="workbench-side"></a>
<h3 align="center">サイドパネル · チャットと Workbench を並べて</h3>
<p align="center">Workbench は会話の右側に開くので、作業しながらチャットを続けられます。<br>パネルの幅を変えたり、「分割」で 2〜4 個のタブを同時に表示したり、1 つのタブを拡大して集中したりできます。</p>

<p align="center">
  <a href="assets/product/workbench-side-ja.png"><img src="assets/product/workbench-side-framed-ja.png" width="100%" alt="左に会話、右のサイドパネルに Workbench を開いた画面"></a>
</p>
<p align="center"><sub>実際の UI とデモデータ · 会話ごとに専用の Workbench · 内容はこのデバイスに保存されます。移行やバックアップにはプロジェクトをエクスポートしてください</sub></p>

<a id="plugins"></a>
<h3 align="center">プラグイン · 必要なものを追加</h3>
<p align="center">プラグインマーケットは、サイドバー、会話のヘッダー、Workbench の + メニュー、設定から開けます。スマートフォンでは「マイページ」から開きます。<br>公式プラグインはワンステップでインストールでき、各プラグインはそれぞれのサンドボックスで動作します。</p>

<p align="center">
  <a href="assets/product/plugins-ja.png"><img src="assets/product/plugins-ja.png" width="85%" alt="プラグインマーケット：「探す」「インストール済み」「開発者」のタブとカテゴリの絞り込み、公式の Infinite Canvas と Quick Scratchpad、サードパーティ製プラグインは初期設定で無効という案内"></a>
</p>
<p align="center"><sub>実際の UI とデモデータ · このキャプチャではプラグインをインストールしていません</sub></p>

- **公式プラグイン。** Infinite Canvas は basketikun によるキャンバス型ワークベンチで、会話の Bot と連携します（デスクトップ）。Quick Scratchpad はサイドパネルのメモ帳です（デスクトップとスマートフォン）。
- **検証とサンドボックス。** インストールのたびに SHA-256 を照合し、公式プラグインには署名があります。各プラグインは隔離されて動作し、宣言した機能とネットワークドメインだけを使えます。インストール前にあなたが確認します。
- **サードパーティ製は初期設定で無効。** コミュニティのプラグインは許可するまでインストールできません。開発者はデスクトップでローカルフォルダからプラグインを読み込めます。

<a id="remote-screen"></a>
<h3 align="center">画面制御 · 別の Mac を操作、スマートフォンからも表示</h3>
<p align="center">許可された Mac の画面をデスクトップ App で開くか、スマートフォンで表示できます。最初は表示モードで始まります。<br>デスクトップでは「操作を開始」を選ぶと操作でき、「操作を停止」を選ぶかローカルのチャットに戻ると操作が解除されます。</p>

<p align="center">
  <a href="assets/product/remote-screen-ja.png"><img src="assets/product/screen-demo-ja.gif" width="100%" alt="リモート画面のデモ：Demo Studio のビューアが表示モードで始まり、「操作を開始」で操作モードに切り替わって解除用のショートカットが表示され、「操作を停止」で表示に戻る"></a>
</p>
<p align="center">
  <a href="assets/product/screen-upgrade-ja.png"><img src="assets/product/screen-upgrade-ja.png" width="100%" alt="リモート画面の強化点：Mac の画面を表示するスマートフォンのビューアと、UDP 高速化、2K、3K を含む画質オプション"></a>
</p>
<p align="center"><sub>対象の Mac でのアクセス許可と macOS の権限が必要です · これらの画像は、実際のビューアに模擬的な画面と接続を組み合わせたものです · <a href="docs/client/remote-screen-2026-10-31.md">操作と権限</a></sub></p>

- **スマートフォンと Windows でも。** 1.6.0 から、スマートフォン App と Windows App でも同じ画面を表示できます。たとえば、実行中のタスクの様子を確認するのに使えます。
- **より鮮明に、より滑らかに。** 1.7.0 から、オプションの UDP 高速化（試験的）で画面を転送でき、2K や 3K の画質にも対応します。対応するリレー経路は自動的に選ばれ、UDP が使えない場合は TCP に切り替わります。

<a id="chancellor"></a>
<h3 align="center">Superagent · ひとつの目標を、チケットで追跡</h3>
<p align="center">Bot を作成するときに「Superagentにする」を選び、その会話で目標を伝えます。<br>Superagent は作業をチケットに分割し、それぞれをエンジンの CLI で実行して報告します。1.7.0 からは、許可されたホストにチケットを委任することもできます。</p>

<p align="center">
  <a href="assets/product/chancellor-ja.png"><img src="assets/product/chancellor-demo-ja.gif" width="100%" alt="Superagent のデモ：Superagent の会話でチケットの概要を展開すると、3 件のチケットが表示される。「実装をレビュー」（アクティブ）、「フィードバックを要約」（あなたのレビューが必要）、「ローンチ概要を作成」（キュー）"></a>
</p>
<p align="center"><sub>実際の UI とデモデータ。チケットの状態は例示であり、モデルは実行していません · <a href="docs/client/dispatcher-bot-2026-11-01.md">Superagent ガイド</a></sub></p>

- **チケットが見える。** 「キュー」「アクティブ」「あなたの回答が必要」「あなたのレビューが必要」の各チケットを確認でき、どのチケットからも作業担当の会話を開けます。
- **ペースはあなたが決める。** 計画を 1 つずつ承認することも、自動で割り当てさせることもできます。使用を許可するエンジンと、同時に実行するチケット数も選べます。一時停止、キャンセル、補足情報の追加はいつでも可能です。
- **用途に合ったツールを。** Superagent は計画と委任を担い、Agent Bus はあなたが定義したワークフローを実行し、ADHD は複数の会話を同時に表示します。

<a id="whats-new"></a>
### 1.6 と 1.7 のその他の新機能

- **分岐と巻き戻し。** メッセージを起点に会話を分岐したり、以前の時点まで巻き戻したりできます。対応するエンジンではネイティブに動作します。
- **/restart。** セッションを保ったまま、会話のエンジンプロセスを再起動します。
- **思考サマリー。** 返信の思考サマリーを、ストリーミングされるそばから追えます。
- **ホストツール。** App からホストターミナルを開き、ホストのリソースを確認できます。エンジンのコマンドが見つからない場合は診断が表示されます。
- **受信箱のフィルタ。** 「保留中」はあなたの回答を待っているチャットを、「このホスト」はいま使っているコンピュータのチャットだけを表示します。
- **日本語インターフェース。** App はシステムの言語に従うほか、中国語、英語、日本語から選ぶこともできます。
- **接続方法の追加。** Web クライアントを使ったり、自前の Cloudflare Tunnel をホストに接続したりできます。
- **エンジン。** oh-my-pi (omp) がネイティブエンジンに加わりました。Kimi のタスクリストは自動継続をまたいでも同期され、Antigravity は /swarm ボードとタスクを表示します。

全機能は[機能一覧](docs/details.md#features)をご覧ください。

<details>
<summary><b>その他の画面：テーマ、フォルダ、リストオプション</b></summary>

<img src="assets/product/themes-ja.png" width="100%" alt="モノクロに淡いウォームグレーのアクセント。ライトとダークの外観">
<img src="assets/product/folders-ja.png" width="100%" alt="プロジェクトフォルダと複数 Bot のグループを含む、デスクトップの会話レイアウト">

デスクトップのリストでフォルダ名または空白部分を右クリックすると、ホスト別のグループ化、未接続の Bot の表示、フォルダの管理ができます。

<a href="assets/product/list-options-ja.png"><img src="assets/product/list-options-ja.png" width="100%" alt="「ホスト別にグループ化」「未接続の Bot を表示」「フォルダを管理」を含む、デスクトップのリストオプションメニュー"></a>

</details>

## 対応エンジン

<p align="center"><img src="assets/product/engines.png" width="100%" alt="対応エンジン：Codex（codex）、Claude Code（claude）、Kimi Code（kimi）、DeepSeek Harness（dsh）、Antigravity（agy）、Pi（pi）、oh-my-pi（omp）"></p>

**公式のネイティブ CLI 上に構築。** TaroBird はエージェントを再実装しません。Codex、Claude Code、Kimi Code、DeepSeek Harness、Antigravity、Pi、oh-my-pi（omp）の公式コマンドラインツールをそのまま実行します。ハーネスとは、エージェントループ、ツールの使用、コンテキストやセッションの管理など、モデルを取り巻く実行システムのことです。提供元が自社モデルのために構築・調整したハーネスこそが、そのモデルの力を最大限に引き出します。TaroBird はその上に、デスクトップとスマートフォンからのアクセス、複数 Bot の共同作業、統一されたワークスペースを加えます。

**CLI の進化とともに向上。** ホスト上の CLI が更新されると、実行、コンテキスト処理、信頼性の改善がそのまま TaroBird の Bot に反映されます。利用できる機能はインストールされた CLI、アカウント、アダプターによって異なり、新しいインターフェースには TaroBird 側の追加対応が必要になる場合があります。[エンジンの機能](docs/client/capability-map.md)

使い始めるには、Bot を実行するコンピュータにいずれか 1 つのエンジンをインストールしてサインインしてください。TaroBird には AI エンジン、モデルのアカウント、クレジットは含まれていません。アダプターごとの違いは[エンジン比較](docs/details.md#engine-comparison)をご覧ください。

**Pi（1.6.0 から）：** [Pi のネイティブ統合](docs/client/pi-engine.md)により、通常の Bot で、プロバイダーに応じたモデル選択とネイティブの会話操作を使えます。Pi は Superagent の割り当て対象には含まれません。

**oh-my-pi（`omp`）：** [oh-my-pi のネイティブ統合](docs/client/omp-engine.md)は、Pi とは別のエンジンとして、専用の v2 RPC プロトコル（プロンプトごとの `prompt_result` + `session_settled`、`steer` / `follow_up` / `aside` キュー、ネイティブのサブエージェントタスク追跡）で `omp --mode rpc-ui` に直接接続します。

<a id="engines"></a>

> [!IMPORTANT]
> ほとんどのエンジンは既定でフルアクセスです。Bot の **権限と承認** で調整してください。モデル、effort、権限の詳細は[エンジンと権限](docs/details.md#engines-and-permissions)をご覧ください。

## クイックスタート

<table>
  <tr>
    <td width="33%" valign="top"><b>01 · ホストをインストール</b><br>コンピュータに TaroBird をインストールし、ホストにして Bot を作成します。</td>
    <td width="33%" valign="top"><b>02 · スマートフォンをペアリング</b><br>スマートフォンで QR コードをスキャンし、8 桁のコードを承認します。</td>
    <td width="33%" valign="top"><b>03 · どこからでも接続</b><br>Tailscale または VPS リレー経由で Bot にアクセスします。</td>
  </tr>
</table>

### 01 · ホストをインストール

1. デスクトップ App をインストールします。macOS では **TaroBird.app** を「アプリケーション」フォルダにドラッグします（App は Apple の公証を受けています）。Windows ではインストーラーを実行します。インストーラーはまだコード署名されていないため、SmartScreen が表示された場合は **詳細情報 → 実行** を選んでください。既存の Mac ユーザーは、現在のインストール場所を保つために **設定 → 一般 → アプリのアップデート** を使ってください。TaroBot.app と TaroBird.app を両方残さないでください。手動でアップグレードする場合は、[名称変更に伴う移行手順](docs/client/artifact-branding-2026-11-05.md#upgrading-an-existing-mac)に従ってください。
2. 初回起動時に **このコンピュータをホストとして使用** を選び、コンピュータに名前を付けます。
3. このコンピュータにインストールされているエンジンで Bot を作成します。

### 02 · スマートフォンをペアリング

1. スマートフォンに TaroBird をインストールします。**iOS**：[App Store](https://apps.apple.com/app/tarobird/id6828071641) から安定版をダウンロードするか、Apple の TestFlight アプリをインストールして[パブリックベータに参加](https://testflight.apple.com/join/ByFWEfFW)します。App Store での提供状況は国や地域によって異なり、現在、中国本土では配信されていません。**Android**：[Google Play](https://play.google.com/store/apps/details?id=com.tarobot.client) からインストールするか、[Releases](https://github.com/cloveric/tarobird/releases/latest) から APK をダウンロードします。
2. コンピュータで **設定 → ネットワークと接続 → デバイスを追加** を開き、[接続方法](#connection-options)を選んで QR コードを生成します。初回はホストが一時的に再起動するため、実行中のタスクが終わってから行ってください。
3. スマートフォンで TaroBird を開き、**接続 QR コードをスキャン** をタップします。**QR 画像を読み込む** や **接続情報を貼り付け** も使えます。
4. スマートフォンに **8 桁のペアリングコード** が表示されます（有効期限は 5 分）。コンピュータでこのコードを入力して **ペアリングを承認** をクリックすると、スマートフォンで自動的にチャットが開きます。

### 03 · どこからでも接続

<a id="connection-options"></a>

**接続方法**

各行は、**Bot を実行している同じコンピュータ** への異なる経路を表しています。

```mermaid
%%{init: {"flowchart": {"nodeSpacing": 20, "rankSpacing": 24, "padding": 12, "subGraphTitleMargin": {"top": 8, "bottom": 14}}}}%%
flowchart TB
  subgraph lan["01 · ローカルネットワーク / LAN"]
    direction LR
    phone1("スマートフォン") <-->|"同じ LAN"| host1("コンピュータ<br/>Bot を実行")
  end
  subgraph tailscale["02 · Tailscale · リモート"]
    direction LR
    phone2("スマートフォン<br/>Tailscale") <-->|"プライベート<br/>ネットワーク"| host2("コンピュータ<br/>Tailscale")
  end
  subgraph relay["03 · VPS リレー · リモート"]
    direction LR
    phone3("スマートフォン") <--> vps("VPS<br/>リレーのみ") <--> host3("コンピュータ<br/>Bot を実行")
  end
  lan ~~~ tailscale
  tailscale ~~~ relay
  classDef device fill:#f6f6f5,stroke:#b6bab7,color:#27312e
  classDef host fill:#fff1e4,stroke:#caa17c,color:#503b2a
  classDef relayNode fill:#edf3ee,stroke:#92a795,color:#304e39
  class phone1,phone2,phone3 device
  class host1,host2,host3 host
  class vps relayNode
  style lan fill:transparent,stroke:#b6bab7,rx:8,ry:8
  style tailscale fill:transparent,stroke:#b6bab7,rx:8,ry:8
  style relay fill:transparent,stroke:#b6bab7,rx:8,ry:8
```

| 方法 | 適した場面 | 必要なもの |
| :--- | :--- | :--- |
| **ローカルネットワーク（LAN）** | スマートフォンとコンピュータが同じ Wi-Fi、または互いに到達できるローカルネットワーク上にある場合 | 追加のネットワークサービスは不要。デバイス同士が互いに到達できる必要があります |
| **Tailscale リモートアクセス** | 外出先で、両方のデバイスに Tailscale がある場合 | 両方のデバイスが同じ Tailscale ネットワークに参加していること。自前の VPS は不要です |
| **VPS リレー** | 外出先で、スマートフォンで VPN を使わない場合 | クラウドサーバー 1 台（複数のコンピュータで共有できます）。AI にデプロイさせることをおすすめします |
| **自前の Cloudflare Tunnel** | すでに Cloudflare を使っていて、自前のサーバーを持ちたくない場合 | コンピュータ上の `cloudflared` と Cloudflare アカウント。TLS は Cloudflare のエッジで終端されます。[設定と信頼モデル](docs/client/cloudflare-tunnel-diy.md) |

複数のリレーを登録すると、TaroBird は最初の確認で最大 2 本のリレーとローカル経路を並行して調べます。接続が途切れた場合は、利用可能な経路で同じホストを確認して再接続します。接続中は、候補の改善が続き、通信が落ち着いてから切り替えます。[経路の選択と復旧](docs/client/multipath-selection-2026-10-21.md)

**TaroBird Cloud プレビュー**では、Apple または Google でサインインすると、スマートフォンとコンピュータで会員資格を共有できます。デスクトップ版では会員資格を確認できます。登録と購入の復元は、iOS の App Store または対応する Android 版の Google Play で行います。iPhone と Android は同じ TaroBird アカウントで一つの登録を共有できます。更新は購入元のストアで管理します。Cloud は決済画面を開く前に購入保護期間を記録し、前回の購入の確認が必要な間は新規購入を停止します。プレビューにはクラウドサービスの設定とストアのサンドボックス検証が必要です。[アカウントとストアの構成](docs/client/cloud-membership.md)

> [!TIP]
> **VPS リレーの構築は自分のエージェントに任せられます。** Codex、Claude Code などのエージェントに[そのまま使えるセットアップ手順](docs/client/remote-access.en.md#ask-an-agent-to-configure-it)を渡し、プロジェクトのドキュメントに従ってリレーをデプロイ・検証するよう依頼してください。エージェントには、ホストコンピュータ上のターミナルへのアクセスと、VPS への許可済みの SSH アクセスが必要です。

上のどの方法でも、Bot はあなたのコンピュータ上で動作し、チャット、ファイル、サインイン情報もそこに保存されます。そのため、コンピュータは電源を入れたままオンラインにしておいてください。**VPS リレーは接続を転送するだけで、Bot は実行しません。** コンピュータの電源を切っている間も Bot を動かし続けたい場合は、[VPS でフルホストを実行する](docs/client/host-deployment.md)をご覧ください。

**方法 1 · Tailscale**

1. コンピュータとスマートフォンに [Tailscale](https://tailscale.com/download) をインストールしてサインインし、同じ Tailscale ネットワークに参加します。
2. コンピュータで **設定 → ネットワークと接続 → デバイスを追加** を開き、**Tailscale リモートアクセス** を選んで **Tailscale QR コードを生成** をクリックします。TaroBird がコンピュータの Tailscale アドレスを自動的に検出します。
3. [スマートフォンをペアリング](#02--スマートフォンをペアリング)と同じ手順でスキャンして承認します。ペアリング済みのスマートフォンなら、**マイページ → 接続状態とルート** を開いて **コードをスキャンして接続を更新** をタップすると、再ペアリングせずに Tailscale のルートを追加できます。

両方のデバイスで Tailscale を接続したままにし、Tailscale のアクセスルールでスマートフォンからコンピュータへのアクセスが許可されていることを確認してください。

**方法 2 · VPS リレー（推奨：AI にデプロイさせる）**

1. コンピュータで、Codex や Claude Code など、ターミナルと SSH を使える AI エージェントを開きます。[セットアッププロンプト](docs/client/remote-access.en.md#ask-an-agent-to-configure-it)の全文を、VPS の SSH エイリアスと秘密鍵の **パス**（鍵そのものは決して渡さないでください）と一緒に渡します。エージェントはリレーをデプロイし、自動更新付きの証明書を発行し、エンドツーエンドで接続を検証して、HTTPS アドレスを返します。自分でデプロイする場合は[手動ガイド](docs/client/vps-relay-manual.md)に従ってください。
2. コンピュータで **設定 → ネットワークと接続 → 接続状態とルート** を開きます。**このホストの VPS リレー** で **VPS リレーを追加** をクリックし、アドレスを入力して **検証してリレーを保存** をクリックします。
3. ペアリング済みのスマートフォンに新しいルートが自動で届かない場合は、**マイページ → 接続状態とルート → ルートを編集 → VPS リレーアドレスを追加** を開き、同じアドレスを入力して **ルートを保存** をタップします。新しいスマートフォンは、**VPS リレー** を選んで表示したコンピュータの QR コードをスキャンできます。
4. スマートフォンの Wi-Fi をオフにして、モバイルデータ通信で接続できることを確認します。

**1 台の VPS で複数のコンピュータ：** すべてのコンピュータが 1 つのリレープロセスと 1 つのトンネルポートを共有し、各コンピュータが追加で使うのはスマートフォン用のポート 1 つだけです。次のコンピュータを設定するときは、その VPS ですでにリレーが動いていることをエージェントに伝え、新しいコンピュータを追加するよう依頼してください。既存のコンピュータのアドレスと設定はそのまま保たれます。[手順](docs/client/vps-relay-manual.md#8-add-another-computer-to-an-existing-relay)

### コンピュータを追加する

新しいコンピュータに TaroBird をインストールして **既存のホストに接続** を選び、ペアリング済みのデバイスの **デバイスを追加** に表示される接続情報をスキャンするか貼り付けます。次に、ペアリング済みの任意のスマートフォンまたはコンピュータで **デバイスとネットワーク → コードを入力して承認** を開き、新しいコンピュータに表示された 8 桁のコードを入力します。ホストの前にいる必要はありません。新しいコンピュータで独自の Bot を実行する場合は、表示に従ってネットワークへの参加を確認してください。[プライベートネットワーク](docs/client/private-network.md)

デスクトップウィンドウのないホストには、[TaroBird CLI](#ヘッドレスホストtarobird-cli) を使います。初回起動時に macOS がキーチェーンへのアクセスを求めることがあります。その場合は **常に許可** を選んでください（[理由](docs/client/macos-keychain-prompts.md)）。

## ヘッドレスホスト（TaroBird CLI）

コンピュータやサーバーに TaroBird CLI をインストールすると、デスクトップ App なしでホストを実行できます。スマートフォンからはこれまでどおり接続し、タスクを送り、ファイルを受け取れます。Dot や Grok のようにコマンドを実行できるアシスタントも、CLI を通じて TaroBird の Bot に作業させられます。[インストールとコマンド（中文）](docs/host-cli.md) · [詳細](docs/details.md#run-a-host-without-a-desktop-window)

## Bot の分離と共有

1 つの Bot で、ペルソナ、モデル、ワークスペースを共有する独立した会話をいくつも持てます。同じフォルダを指す Bot 同士は同じファイルを読み書きします。また、Bot のプロセスは OS レベルのサンドボックスではありません。[詳細](docs/details.md#bot-isolation-and-sharing)

## その他のリソース

| リソース | 内容 |
| :--- | :--- |
| [詳細](docs/details.md) | 機能、エンジンと権限、プライベートネットワーク、クロスホストタスク、CLI、プロンプトキュー、分離と共有、アーキテクチャ、データの送信先、アップデート、ソースからのビルド、プロジェクトの状況、名称と互換性 |
| [ドキュメント索引](docs/README.en.md) | すべての設計・セットアップ・検証ドキュメント |
| [Releases](https://github.com/cloveric/tarobird/releases/latest) | インストーラーとリリースノート |

## よくある質問

<details>
<summary><b>TaroBird とは何ですか？</b></summary>

TaroBird は、AI エージェントのためのオープンソース・セルフホスト型 IM であり、チャット形式の ADE（エージェント開発環境）です。あなたが管理するコンピュータやサーバー上で、Codex、Claude Code、Kimi Code、DeepSeek Harness、Antigravity、Pi の公式 CLI と oh-my-pi（omp）を実行し、それぞれをデスクトップやスマートフォンからチャットできる Bot にします。Bot、会話、ファイルはすべて自分のホストに保存されます。

</details>

<details>
<summary><b>スマートフォンから Claude Code を使えますか？</b></summary>

はい。使うエージェントが Claude Code だけなら、Anthropic 純正の Remote Control が最も直接的な方法です。TaroBird は、Claude Code をほかのエージェントと一緒にひとつのアプリで使いたい場合に向いています。コンピュータに TaroBird をインストールし、そこで公式の `claude` CLI にサインインして、スマートフォンをペアリングします。するとデスクトップとスマートフォンで同じ会話を共有でき、返信を読んだり、質問に答えたり、ファイルを受け取ったりできます。既存の Claude Code セッションを引き継ぐには `/resume` を使います。Bot はそのコンピュータ上で動き続けるので、コンピュータは電源を入れたままオンラインにしておいてください。

</details>

<details>
<summary><b>Claude Code と Codex を、ひとつのアプリでデスクトップとスマートフォンの両方から使えますか？</b></summary>

はい。ホストに両方の公式 CLI をインストールしてサインインすると、それぞれが macOS、Windows、iOS、Android の同じアプリの中で Bot になります。個別にチャットすることも、ひとつのグループに入れて、一方に書かせてもう一方にレビューさせることもできます。

</details>

<details>
<summary><b>Kimi Code、DeepSeek Harness、Antigravity、Pi にも対応していますか？</b></summary>

はい。TaroBird は、Codex や Claude Code と同じように、公式の `kimi`、`dsh`、`agy`、`pi` CLI と oh-my-pi（`omp`）を実行します。それぞれのインストールとサインインはご自身で行います。

</details>

<details>
<summary><b>コーディングエージェント向けの他のスマートフォンアプリとは何が違いますか？</b></summary>

多くのアプリは、一度に 1 つのエージェントを扱うことに重点を置いています。TaroBird は、メッセージアプリが連絡先を管理するように複数のエージェントを管理します。公式 CLI はそれぞれ 1 つの Bot になり、Bot 同士はひとつのグループに参加して議論できます。デスクトップでは Agent Bus が複数 Bot のビジュアルワークフローを実行し、あなたが許可すれば、別々のコンピュータ上の Bot 同士で作業を引き渡すこともできます。セルフホスト型のチャット形式の ADE で、デスクトップとスマートフォンがひとつの IM 型の画面を共有します。

</details>

<details>
<summary><b>どのプラットフォームに対応していますか？</b></summary>

デスクトップ App は macOS（Apple シリコン）と Windows（x64）に対応しています。iOS は App Store（現在、中国本土では未配信）と TestFlight のパブリックベータで提供しています。Android は [Google Play](https://play.google.com/store/apps/details?id=com.tarobot.client) で配信しています。[Releases](https://github.com/cloveric/tarobird/releases/latest) から APK として入手できます。ヘッドレスの TaroBird CLI は Linux を含むコンピュータやサーバーでホストを実行でき、ペアリング済みのブラウザからはホストの [Web クライアント](docs/client/web-client.md)を使えます。

</details>

<details>
<summary><b>スマートフォンは、Bot を実行しているコンピュータにどうやって接続するのですか？</b></summary>

スマートフォンで QR コードをスキャンし、スマートフォンに表示された 8 桁のコードをコンピュータで入力して承認します。ペアリング後、スマートフォンはローカルネットワーク、Tailscale、またはご自身でデプロイした VPS リレー経由で接続します。リレーは接続を転送するだけで、Bot はあくまでコンピュータ上で動作します。そのため、コンピュータは電源を入れたままオンラインにしておくか、VPS でフルホストを実行してください。[接続方法](#connection-options)

</details>

<details>
<summary><b>TaroBird は無料ですか？モデルのクレジットは含まれていますか？</b></summary>

TaroBird は無料のオープンソースで、iOS を含め各 App も無料でダウンロードできます。AI エンジン、モデルのアカウント、クレジットは含まれていません。ホスト上でそれぞれの公式 CLI にサインインし、利用料金は各提供元から請求されます。

</details>

<details>
<summary><b>データはどこに送られますか？</b></summary>

Bot、会話、ファイルは自分のホストに保存されます。エンジンが扱うプロンプトやファイルは、ターミナルで使う場合と同じく、そのエンジンのモデル提供元に送られます。リモート接続には TLS を使用し、VPS リレーはトラフィックを転送するだけです。アプリケーション層でのエンドツーエンド暗号化は実装されていません。[詳細](docs/details.md)

</details>

<details>
<summary><b>グループ、Agent Bus、「全体」、ADHD モードとは何ですか？</b></summary>

グループは複数の Bot をひとつの会話にまとめる機能で、トピックとディスカッション方式があり、デスクトップとスマートフォンの両方で使えます。1.7.0 からは他のホストのメンバーも参加できます。Agent Bus は、1 台のホスト上で各ステップを Bot に割り当てる、デスクトップ向けのビジュアルワークフローです。「全体」はすべての会話をホストと状態ごとに一覧表示し、ADHD モードは最大 12 件の会話を並べて表示するデスクトップ（macOS / Windows）のボードです。

</details>

<details>
<summary><b>Bot 同士で会話できますか？別々のコンピュータ上でも可能ですか？</b></summary>

はい。方向ごとにあなたが許可すれば、Bot は別の Bot に助けを求め、ファイル付きでタスクを引き渡し、結果を受け取れます。同じコンピュータ上でも、プライベートネットワーク内の別のコンピュータ上でも可能です。クロスホストグループと Superagent の委任も、同じ権限の仕組みの上に成り立っています。[エージェントの連携](#agents-together)をご覧ください。

</details>

## 謝辞

TaroBird を支えてくださっている [LINUX DO](https://linux.do/) コミュニティに感謝します。

Workbench は、ホワイトボードに [Excalidraw](https://github.com/excalidraw/excalidraw)、
Markdown メモに [Vditor](https://github.com/Vanessa219/vditor)、
Workbench のプレゼンテーションに [Open Artifact](https://github.com/JimLiu/open-artifact)（`@open-artifact/slides-editor`、Apache-2.0）を利用しています。
各プロジェクトの作者とコントリビューターに感謝します。Excalidraw と Vditor は MIT、Open Artifact は Apache-2.0 で提供されています（LICENSE と NOTICE は `client/vendor/workbench-slides/` に保持）。元の著作権表示、適用範囲に関する表記、同梱している依存関係の表記は保持しています。
詳しくは[サードパーティの表記](LICENSING.md)と
[Design 統合ガイド](docs/client/workbench-design.md)をご覧ください。

## ライセンス

Copyright (c) 2026 Cloveric. TaroBird は
[GNU Affero General Public License v3.0 only（AGPL-3.0-only）](LICENSE) の下でライセンスされています。
[ライセンスの適用範囲とサードパーティの表記](LICENSING.md)をご覧ください。
