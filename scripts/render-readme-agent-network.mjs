// Authored documentation diagram. Fictional Hosts and Bots; no Host or model invocation.
// The mascots are the App's own preset avatar images, as assigned to the README demo Bots.
// Usage: node scripts/render-readme-agent-network.mjs [zh|en|ja ...]
import { chromium } from '../client/node_modules/@playwright/test/index.mjs';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { captureProvenance } from './readme-provenance.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { readmeAvatars, readmeLocaleArgs, readmeText } from './readme-appearance.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
const output = path.join(root, 'assets/product');
const W = 1280, H = 812;
const font = (await readFile(path.join(root, 'assets/product/fonts/InstrumentSans-Regular.ttf'))).toString('base64');
const mascot = Object.fromEntries(await Promise.all(Object.entries(readmeAvatars).map(async ([role, preset]) =>
  [role, `data:image/webp;base64,${(await readFile(path.join(root, `client/src/assets/bot-mascots/${preset}.webp`))).toString('base64')}`])));
const locales = readmeLocaleArgs(process.argv.slice(2)), images = [];
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 2 });
const esc = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
const text = (x,y,s,size=20,color='#70685f',weight=400,extra='') => `<text x="${x}" y="${y}" font-size="${size}" fill="${color}" font-weight="${weight}" ${extra}>${esc(s)}</text>`;
const rect = (x,y,w,h,fill='#fff',r=20,stroke='#ded8cf',extra='') => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}" stroke="${stroke}" ${extra}/>`;
const icon = (x,y,kind,color='#817166') => `<g transform="translate(${x} ${y})" fill="none" stroke="${color}" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${({computer:'<rect x="1" y="2" width="24" height="17" rx="3"/><path d="M8 24h10M13 19v5"/>',server:'<rect x="4" y="1" width="18" height="24" rx="3"/><path d="M8 7h10M8 13h10M8 19h3"/>'})[kind]}</g>`;
const avatar = (x,y,size,role) => `<circle cx="${x+size/2}" cy="${y+size/2}" r="${size/2}" fill="#f3eee7"/><image href="${mascot[role]}" x="${x+size*0.06}" y="${y+size*0.06}" width="${size*0.88}" height="${size*0.88}"/>`;
const chip = (x,y,w,label,fill='#eee8df',color='#897055') => rect(x,y,w,38,fill,11,fill)+text(x+w/2,y+25,label,16,color,500,'text-anchor="middle"');
const line = (d,kind) => `<path d="${d}" fill="none" stroke="${kind==='ask'?'#a87a56':'#788b76'}" stroke-width="${kind==='ask'?2.4:2}" ${kind==='ask'?'':'stroke-dasharray="5 5"'} marker-end="url(#${kind})"/>`;
try {
 for (const locale of locales) {
  const w=(en,cn,jp)=>({en,zh:cn,ja:jp})[locale], app=key=>readmeText(locale,key);
  // Left: four Bots on one Host, linked by ask (solid) and reply (dashed) messages.
  const bot=(x,y,role,name,task)=>rect(x,y,220,84,'#fff',14,'#e8e3dc')+avatar(x+14,y+18,48,role)+text(x+74,y+40,name,19,'#302b27',600)+text(x+74,y+64,task,15);
  const remoteBot=(x,y,role,name)=>avatar(x,y,30,role)+text(x+40,y+21,name,16,'#302b27',500);
  const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="title desc">
  <title id="title">${esc(w('How Bots work together, on one computer and across your computers','Bot 如何协作：同一台电脑，或跨多台电脑','Bot の連携：1 台のコンピュータ内でも、複数のコンピュータ間でも'))}</title>
  <desc id="desc">${esc(w('On one computer, Bots message each other, share groups, run Agent Bus workflows and take Superagent tickets. Across computers in a private network, a coordinating Bot on Studio Mac sends tasks and files to Bots on Build PC and a server and receives their results; cross-host groups and Superagent delegation arrive in 1.7.0. Each direction needs permission from the receiving owner. Illustration only.','同一台电脑上，Bot 之间互发消息、同在群组、运行 Agent Bus 流程、接幕僚长的工单。在私有网络的多台电脑之间，工作室 Mac 上的统筹 Bot 把任务和文件交给构建 PC 与服务器上的 Bot，再收回结果；1.7.0 起支持跨主机群组与幕僚长委派。每个方向都需要接收方拥有者授权。仅为示意。','1 台のコンピュータ内では、Bot 同士がメッセージを送り合い、グループを共有し、Agent Bus のワークフローを実行し、Superagent のチケットを引き受けます。プライベートネットワーク内の複数のコンピュータ間では、スタジオ Mac の統括 Bot がビルド PC とサーバーの Bot にタスクとファイルを送り、結果を受け取ります。1.7.0 からクロスホストグループと Superagent の委任に対応。方向ごとに受信側の所有者の許可が必要です。図は例示です。'))}</desc>
  <defs>${[['ask','#a87a56'],['reply','#788b76']].map(([id,c])=>`<marker id="${id}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M2 2 8 5 2 8" fill="none" stroke="${c}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></marker>`).join('')}</defs>
  ${rect(0,0,W,H,'#f8f7f4',24,'#f8f7f4')}
  ${text(48,42,'TAROBIRD / AGENTS TOGETHER',14,'#8b7e71',600,'letter-spacing="2"')}
  ${text(48,94,w('Bots that ask, hand off and report back.','Bot 互相求助、交接工作，再把结果带回来。','Bot 同士で頼み、引き継ぎ、結果を返す。'),35,'#302b27',600)}
  ${text(48,132,w('On one computer, or across the computers in your private network.','在同一台电脑上，或在你私有网络里的多台电脑之间。','1 台のコンピュータ内でも、プライベートネットワーク内の複数のコンピュータ間でも。'),22)}

  ${rect(32,168,596,572,'#f0ede7',24,'#e0dad1')}
  ${text(56,200,w('ON ONE COMPUTER','同一台电脑','1 台のコンピュータ内'),14,'#8b7e71',600,'letter-spacing="1.5"')}
  ${rect(56,218,548,360)}
  ${icon(80,238,'computer')}${text(122,259,w('Studio Mac','工作室 Mac','スタジオ Mac'),23,'#302b27',600)}
  <path d="M438 252H466" stroke="#a87a56" stroke-width="2.4" marker-end="url(#ask)"/>${text(474,258,w('ask','托付','依頼'),15,'#996c48',500)}
  <path d="M520 252H548" stroke="#788b76" stroke-width="2" stroke-dasharray="5 5" marker-end="url(#reply)"/>${text(556,258,w('reply','回复','返信'),15,'#667e61',500)}
  ${bot(80,284,'codex',w('Coordinator','统筹助手','統括 Bot'),w('Plans and collects','拆分并汇总','分担とまとめ'))}
  ${bot(360,284,'claude',w('Review Bot','审阅 Bot','レビュー Bot'),w('Checks the draft','检查草稿','下書きを確認'))}
  ${bot(80,432,'kimi',w('Research Bot','研究 Bot','リサーチ Bot'),w('Gathers sources','整理资料','資料を集める'))}
  ${bot(360,432,'deepseek',w('Writing Bot','写作 Bot','執筆 Bot'),w('Drafts the copy','撰写初稿','下書きを書く'))}
  ${line('M306 314H352','ask')}${line('M354 340H308','reply')}
  ${line('M306 462H352','ask')}${line('M354 488H308','reply')}
  ${line('M170 374V424','ask')}${line('M210 426V376','reply')}
  ${line('M450 374V424','ask')}${line('M490 426V376','reply')}
  ${text(80,556,w('Bots ask each other for help, then continue with the result.','Bot 互相求助，拿到结果后继续工作。','Bot 同士で助けを求め、結果を受けて作業を続けます。'),17)}
  ${chip(56,598,548,w('Bot messages · one click for all local Bots','Bot 通信 · 本机所有 Bot 一键开通','Bot 通信 · このホストの全 Bot をワンクリックで許可'),'#f4eadc','#996c48')}
  ${chip(56,646,140,app('群组'))}${chip(208,646,150,'Agent Bus')}${chip(370,646,234,w('Superagent tickets','幕僚长工单','Superagent のチケット'))}
  ${text(56,718,w('Allow every local direction at once; revoke any one in Settings.','可一键开通本机所有方向；任一方向都能在设置里撤销。','このホストの全方向を一度に許可し、個別の方向は設定で取り消せます。'),16,'#8b7e71')}

  ${rect(652,168,596,572,'#f0ede7',24,'#e0dad1')}
  ${text(676,200,w('ACROSS YOUR COMPUTERS','跨多台电脑','複数のコンピュータ間'),14,'#8b7e71',600,'letter-spacing="1.5"')}
  ${rect(676,218,548,360,'#e9e5de',20,'#d6cfc4','stroke-dasharray="6 6"')}
  ${text(696,244,w('YOUR PRIVATE NETWORK','你的私有网络','プライベートネットワーク'),13,'#837566',600,'letter-spacing="1"')}
  ${rect(696,262,176,292)}
  ${icon(714,280,'computer')}${text(748,300,w('Studio Mac','工作室 Mac','スタジオ Mac'),18,'#302b27',600)}
  ${avatar(748,330,72,'codex')}
  ${text(784,438,w('Coordinator','统筹助手','統括 Bot'),18,'#302b27',600,'text-anchor="middle"')}
  ${text(784,466,w('Splits the work','分配任务','作業を割り振り'),15,'#70685f',400,'text-anchor="middle"')}
  ${text(784,488,w('and collects results','汇总结果','結果をまとめる'),15,'#70685f',400,'text-anchor="middle"')}
  ${rect(988,262,216,136)}
  ${icon(1004,276,'computer')}${text(1038,295,w('Build PC · Windows','构建 PC · Windows','ビルド PC · Windows'),16,'#302b27',600)}
  ${remoteBot(1004,312,'gemini',w('Build & test','构建与测试','ビルドとテスト'))}${remoteBot(1004,352,'agy',w('Code review','代码审阅','コードレビュー'))}
  ${rect(988,418,216,136)}
  ${icon(1004,432,'server')}${text(1038,451,w('Server','服务器','サーバー'),16,'#302b27',600)}
  ${remoteBot(1004,468,'studio',w('Data analysis','数据分析','データ分析'))}
  ${text(1004,529,w('Runs on its own host','在自己的主机上执行','自分のホストで実行'),15)}
  ${line('M872 314H982','ask')}${line('M988 350H878','reply')}
  ${line('M872 470H982','ask')}${line('M988 506H878','reply')}
  ${text(930,404,w('Tasks + files','任务 + 文件','タスク + ファイル'),13,'#996c48',600,'text-anchor="middle"')}
  ${text(930,428,w('Results','结果','結果'),13,'#667e61',600,'text-anchor="middle"')}
  ${chip(676,598,268,w('Cross-host messages','跨主机消息','クロスホストのメッセージ'),'#f4eadc','#996c48')}${chip(956,598,268,w('Cross-host groups · 1.7.0','跨主机群组 · 1.7.0','クロスホストグループ · 1.7.0'))}
  ${chip(676,646,548,w('Superagent delegation · 1.7.0','幕僚长跨机委派 · 1.7.0','Superagent の委任 · 1.7.0'))}
  ${text(676,718,w('Each direction needs permission · the receiving owner decides','每个方向都需要授权 · 由接收方主机的拥有者决定','方向ごとに許可が必要 · 受信側の所有者が決めます'),16,'#8b7e71')}

  ${text(48,780,w('Illustration of the message routes, not a live run · Agent Bus runs within one host · Handed-off files are copied; workspaces never merge.','消息路径示意，不是实际运行 · Agent Bus 在同一台主机内运行 · 交出去的文件会复制到对方主机，工作区不会合并。','メッセージ経路の図で、実際の実行ではありません · Agent Bus は 1 台のホスト内で実行 · 渡したファイルはコピーされ、ワークスペースは統合されません。'),15,'#8b7e71')}
  </svg>`;
  await page.setContent(`<meta charset="utf-8"><style>@font-face{font-family:Body;src:url(data:font/ttf;base64,${font})}body{margin:0}svg{display:block;font-family:Body,${locale==='ja'?'"Hiragino Sans",':''}"PingFang SC",sans-serif}</style>${svg}`);
  await page.evaluate(async()=>{await document.fonts.ready;await Promise.all([...document.querySelectorAll('image')].map(image=>new Promise((resolve,reject)=>{const probe=new Image();probe.onload=resolve;probe.onerror=reject;probe.src=image.getAttribute('href');})));});
  const outside=await page.locator('svg text').evaluateAll((nodes,[width,height])=>nodes.filter(n=>{const r=n.getBoundingClientRect();return r.left<0||r.right>width||r.top<0||r.bottom>height}).map(n=>n.textContent),[W,H]);
  if(outside.length)throw new Error(`Text outside diagram: ${outside.join(', ')}`);
  // Every label must stay inside the card, chip or panel that holds it.
  const spill=await page.locator('svg').evaluate(svg=>{
   const boxes=[...svg.querySelectorAll('rect')].slice(1).map(r=>r.getBoundingClientRect());
   return [...svg.querySelectorAll('text')].flatMap(t=>{
    const r=t.getBoundingClientRect(), cx=(r.left+r.right)/2, cy=(r.top+r.bottom)/2;
    const holders=boxes.filter(b=>cx>b.left&&cx<b.right&&cy>b.top&&cy<b.bottom);
    if(!holders.length)return [];
    const inner=holders.reduce((a,b)=>a.width*a.height<b.width*b.height?a:b);
    return r.left<inner.left+4||r.right>inner.right-4?[t.textContent]:[];
   });
  });
  if(spill.length)throw new Error(`Text spills out of its box: ${spill.join(', ')}`);
  const file=`agent-network-${locale}.png`;
  await page.screenshot({path:path.join(output,file),animations:'disabled'});
  images.push({file,locale,size:{width:W*2,height:H*2},avatars:readmeAvatars,sha256:createHash('sha256').update(await readFile(path.join(output,file))).digest('hex')});
  console.log(`Rendered ${file} (${W*2} x ${H*2})`);
 }
 // A single-locale run keeps the other locales' entries.
 const manifest=path.join(output,'agent-network-capture.json');
 let previous=[];
 try{previous=JSON.parse(await readFile(manifest,'utf8')).images??[];}catch{}
 await writeFile(manifest,JSON.stringify({...await captureProvenance(root),rendered:new Date().toISOString(),kind:'authored-diagram',source:'Authored SVG illustration of the message routes (not a UI capture). Fictional Host and Bot names; mascots are the App preset avatar images assigned to the README demo Bots. No Host, network or model was used.',images:[...previous.filter(image=>!locales.includes(image.locale)),...images]},null,2)+'\n');
} finally {await browser.close();}
