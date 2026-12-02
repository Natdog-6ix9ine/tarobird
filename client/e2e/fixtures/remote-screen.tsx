import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { RemoteScreenPanel } from "../../src/RemoteScreenPanel.js";
import type { HubConnection } from "../../src/connection.js";
import type { ScreenUdpStatus } from "../../../src/client-protocol/screen-metrics.js";
import { writeScreenFrame } from "../../../src/client-protocol/screen-wire.js";
import "../../src/styles.css";
import "../../src/side-conversation.css";
const sample=document.createElement("canvas");sample.width=1280;sample.height=720;const ctx=sample.getContext("2d")!;ctx.fillStyle="#e9e7e3";ctx.fillRect(0,0,1280,720);ctx.fillStyle="#fff";ctx.fillRect(120,110,1040,500);ctx.fillStyle="#555";ctx.font="28px sans-serif";ctx.fillText("模拟桌面 · 仅布局验收",160,175);ctx.font="22px sans-serif";ctx.fillText("TaroBot 远程屏幕",160,250);ctx.fillText("这里不是用户桌面，没有发送真实键鼠事件。",160,310);
class Decoder {
 static async isConfigSupported(config:any){return{supported:!(new URLSearchParams(location.search).has("no-sharp")&&config.codec==="avc1.640033"&&Math.max(config.codedWidth,config.codedHeight)>2560),config};}state="unconfigured";output:(f:VideoFrame)=>void;constructor(args:{output:(f:VideoFrame)=>void}){this.output=args.output;}
 configure(){this.state="configured";}close(){this.state="closed";}decode(chunk:EncodedVideoChunk){queueMicrotask(()=>{if(this.state==="configured")this.output(new VideoFrame(sample,{timestamp:chunk.timestamp}));});}
}
Object.defineProperty(window,"VideoDecoder",{value:Decoder});
// `?target=windows`: the controlled computer runs Windows. `?shell=win32`: this App runs on Windows.
const query=new URLSearchParams(location.search),targetPlatform=query.get("target")==="windows"?"windows":"macos";
const display={id:"display",nativeId:"1",name:"Mac mini 显示器",revision:1,x:0,y:0,width:1280,height:720,scale:1,rotation:0};
const state={hostUdpStatus:undefined as ScreenUdpStatus|undefined,refuseControl:false,commands:[] as any[],requests:[] as any[],delayStop:false,failStop:false,rejectQuality:false,unconfirmedQuality:false,resumeStop:undefined as (()=>void)|undefined,events:[] as string[],opens:[] as any[],stops:[] as string[],seq:0,generation:1,port:undefined as MessagePort|undefined,timer:0,active:false,delayOpen:false,resumeOpen:undefined as (()=>void)|undefined};
const session={id:"screen_fixture",desktopId:"desktop_mini",deviceId:"viewer",deviceName:"MacBook",generation:"generation_fixture",display,controlAllowed:true,state:"viewing",createdAt:Date.now()};
function frame(){if(!state.active)return;const bytes=writeScreenFrame({key:true,codec:["qhd","sharp"].includes(state.requests.at(-1)?.quality)?"h264":"vp8",sequence:++state.seq,geometryRevision:1,streamGeneration:state.generation,captureMs:Date.now(),width:1280,height:720},new Uint8Array([1,2,3]));state.port!.postMessage(bytes.buffer);}
function stream(){state.port!.postMessage({type:"stream",streamGeneration:state.generation,geometryRevision:1,codec:["qhd","sharp"].includes(state.requests.at(-1)?.quality)?"h264":"vp8",codecString:["qhd","sharp"].includes(state.requests.at(-1)?.quality)?"avc1.640028":"vp8",width:1280,height:720,contentRect:{x:0,y:0,width:1280,height:720}});frame();}
let pending=false;
function status(controlling=false,reason?:string){state.port!.postMessage({type:"state",session:{...session,state:controlling?"controlling":"viewing",...(reason?{reason}:{})},streamGeneration:state.generation,serverTime:Date.now(),...(controlling?{lease:{id:"l".repeat(43),expiresAt:Date.now()+6000,challenge:"c".repeat(43),challengeExpiresAt:Date.now()+3000}}:{})});}
(window as any).tarobotDesktop={version:1,engine:"electron",platform:query.get("shell")??"darwin",on:()=>()=>{},openSocket:async()=>{},invoke:async(command:string,args:any)=>{
 if(command==="desktop_window_read")return (window as any).screenReadNativeWindow?.()??{fullscreen:!!document.fullscreenElement,fullscreenTransitioning:false};
 if(command==="screen_viewer_open"){
  state.opens.push(args);state.active=true;state.seq=0;state.generation=1;clearInterval(state.timer);const channel=new MessageChannel();state.port=channel.port1;
  channel.port1.onmessage=({data})=>{state.commands.push(data);if(data.type==="ack"){state.port!.postMessage({type:"frame-ready",sessionId:session.id,generation:session.generation,streamGeneration:state.generation,frameSequence:data.frameSequence,expiresAt:Date.now()+2000});if(pending){pending=false;status(true);}}else if(data.type==="control"){if(state.refuseControl){state.port!.postMessage({type:"control-refused"});}else{pending=true;state.generation++;stream();}}else if(data.type==="release"){pending=false;status();}else if(data.type==="visibility"){state.active=data.visible;if(!data.visible)state.generation++;else stream();}else if(data.type==="disconnect")state.active=false;};
  window.postMessage({type:"tarobot:screen-port:v1",channelId:args.channelId,sessionId:session.id},location.origin,[channel.port2]);setTimeout(()=>{status();stream();},20);state.timer=window.setInterval(frame,500);if(state.delayOpen)await new Promise<void>(resolve=>state.resumeOpen=resolve);return{sessionId:session.id};
 }
 if(command==="screen_viewer_close"){state.active=false;clearInterval(state.timer);state.stops.push(args.sessionId);state.port?.close();return null;}return null;
}};
const listeners=new Set<()=>void>();
const rtcFixture = state as typeof state & {
 holdRelayLease?: boolean;
 relayLeaseWaiting?: boolean;
 rejectRelayLease?: () => void;
};
const rtcUnavailable = {
 request: async (request: Record<string, unknown>) => {
  if (request.mode !== "relay") throw new Error("screen_test_direct_unavailable");
  rtcFixture.relayLeaseWaiting = true;
  await new Promise<void>(resolve => { rtcFixture.rejectRelayLease = resolve; });
  throw new Error("screen_rtc_relay_unavailable");
 },
 signOffer: async () => "",
 verifyAnswer: () => false,
};
const connection={state:{screenAvailable:true,screenQualityAvailable:true,screenQhdAvailable:!new URLSearchParams(location.search).has("old-host"),route:{name:"Direct" as "Direct"|"Tailscale"|"VPS",url:"http://127.0.0.1:8788"}},subscribe:(f:()=>void)=>{listeners.add(f);return()=>{listeners.delete(f);};},identity:{hubPublicKey:"h"},screenStatus:async()=>({supported:true,enabled:true,canManage:false,permission:"control",desktop:{desktopId:"desktop_mini",instanceId:"instance",loginSession:"login",platform:targetPlatform,capture:"granted",accessibility:true,locked:false,displays:[display,{...display,id:"second",name:"外接显示器"}]},sessions:[],serverTime:Date.now(),udpStatus:state.hostUdpStatus}),screenOpen:async(input:any)=>{state.requests.push(input);state.events.push("open:"+String(input.quality));if(state.rejectQuality&&input.quality)throw new Error("screen_quality_unsupported");return({...(rtcFixture.holdRelayLease ? { rtcSignaling: rtcUnavailable } : {}),join:{...(rtcFixture.holdRelayLease ? { rtc: true } : {}),...(input.quality&&!state.unconfirmedQuality?{quality:input.quality}:{}),session,controlTicket:"a".repeat(43),mediaTicket:"b".repeat(43),expiresAt:Date.now()+30000,serverTime:Date.now()},network:{url:"https://example.invalid",publicKey:"x"}});},screenStop:async(id:string)=>{if(state.failStop)throw new Error("old_host_offline");state.events.push("stop:start");if(state.delayStop)await new Promise<void>(resolve=>state.resumeStop=resolve);state.stops.push(id);state.events.push("stop:done");}} as unknown as HubConnection;
const otherConnection={...connection,state:connection.state,screenStatus:async()=>{const result=await connection.screenStatus();return {...result,desktop:{...result.desktop!,desktopId:"desktop_other"}};},screenStop:async(id:string)=>{state.events.push("other:stop:"+id);},screenOpen:async(input:any)=>{const result=await connection.screenOpen(input);return {...result,join:{...result.join,session:{...result.join.session,desktopId:"desktop_other"}}};}} as HubConnection;
function App(){const[conn,setConn]=useState(connection);(window as any).screenSwitchHost=()=>setConn(otherConnection);const[visible,setVisible]=useState(true),[opened,setOpened]=useState(true);const dialog=useRef<HTMLDialogElement>(null);const standalone=new URLSearchParams(location.search).has("standalone");useEffect(()=>{if(standalone)dialog.current?.showModal();},[standalone]);if(standalone)return <dialog className="screen-connection-dialog" ref={dialog} onCancel={()=>setOpened(false)}>{opened&&<RemoteScreenPanel connection={conn} hostName={conn===connection?"Mac mini":"Other Mac"} visible={visible} standalone close={()=>setOpened(false)}/>}</dialog>;return <div className="app-shell has-side-panel" style={{height:"100vh",position:"relative"}}><aside className="sidebar" style={{width:220,padding:20}}>TaroBot</aside><main className="conversation-main" style={{flex:1,minWidth:0}}><header className="conversation-header" style={{height:64}}>Mac mini · 工作对话</header><p style={{padding:20}}>对话与远程屏幕并排显示</p><textarea aria-label="本地聊天草稿" defaultValue="保留草稿"/><button onClick={()=>setVisible(v=>!v)}>切换面板</button></main>{opened&&<RemoteScreenPanel connection={conn} hostName={conn===connection?"Mac mini":"Other Mac"} visible={visible} close={()=>setOpened(false)}/>}</div>;}
Object.assign(window,{screenFixture:state,screenConnection:connection, screenSetRoute:(name:"Direct"|"Tailscale"|"VPS")=>{connection.state={...connection.state,route:{name,url:connection.state.route?.url??"http://127.0.0.1:8788"}};listeners.forEach(f=>f());}, screenReemitControlling:()=>status(true), screenControlPermission:(allowed:boolean)=>{session.controlAllowed=allowed;status(false,allowed?undefined:"screen_control_not_authorized");}, screenDenyControl:(reason:string)=>status(false,reason), screenGrant:(allowed:boolean)=>{session.controlAllowed=allowed;status();}, screenStream:(value:unknown)=>state.port?.postMessage(value),screenNativeVisibility:(visible:boolean)=>state.port?.postMessage({type:"native-visibility",visible})});createRoot(document.getElementById("root")!).render(<App/>);
