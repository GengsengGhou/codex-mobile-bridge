import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { pairingNetworkError } from '../scripts/network-error.mjs';
const html=await readFile(new URL('../deploy/windows/ui/index.html',import.meta.url),'utf8');
// Mirror the page's declared defer order: locale catalog must precede the desktop controller.
const scripts=await Promise.all([...html.matchAll(/<script\s+src="([^"]+)"\s+defer><\/script>/g)].map(async ([,source])=>({source,code:await readFile(new URL('../deploy/windows/ui/'+source,import.meta.url),'utf8')})));
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function mount(t,{language='zh-CN',deviceName='Fixture PC'}={}) {
  const dom=new JSDOM(html,{url:'https://connector.invalid/ui/index.html',runScripts:'outside-only',pretendToBeVisual:true});
  const calls=[];let receive;
  dom.window.chrome={webview:{postMessage:command=>calls.push(command),addEventListener:(name,handler)=>{receive=handler;}}};
  for(const script of scripts)dom.window.eval(script.code);t.after(()=>dom.window.close());
  const $=id=>dom.window.document.getElementById(id);
  const send=data=>receive({data});
  const answer=(command,result={},ok=true)=>send({type:'result',id:command.id,ok,...(ok?{result}:{error:result})});
  const input=(id,text)=>{$(id).value=text;$(id).dispatchEvent(new dom.window.Event('input',{bubbles:true}));};
  answer(calls[0],{language,deviceName,root:'C:\\fixture',version:'0.2.0',webviewVersion:'154'});
  return {$,calls,send,answer,input,window:dom.window};
}
const online={paired:true,origin:'https://old.example',deviceName:'Old PC',hubConnected:true,hubState:'online',bridgeConnected:true,state:'online',paused:false,autoStart:true};

test('reset remains accessible without pairing or readable status and native cancellation changes no draft', async t => {
  for (const state of [{ paired: false }, { ...online, state: 'waiting' }, null, { paired: true, origin: 'broken', deviceId: 'broken' }]) {
    const ui = mount(t); await tick();
    ui.send({ type: 'status', ...(state ? { status: state } : {}), error: 'fixture unreadable pairing' });
    ui.$('settingsButton').click();
    assert.equal(ui.$('resetCollaborationPairing').disabled, false);
    ui.input('server', 'https://draft.example'); ui.input('pairingCode', 'x'.repeat(43));
    ui.$('resetCollaborationPairing').click(); const request = ui.calls.at(-1);
    assert.equal(request.action, 'reset-collaboration-pairing'); assert.deepEqual(JSON.parse(JSON.stringify(request.payload)), { confirm: true });
    ui.$('resetCollaborationPairing').click(); assert.equal(ui.calls.at(-1).id, request.id);
    ui.answer(request, { cancelled: true }); await tick();
    assert.equal(ui.$('resetOutcome').hidden, true); assert.equal(ui.$('settingsView').hidden, false);
    assert.equal(ui.$('server').value, 'https://draft.example'); assert.equal(ui.$('pairingCode').value, 'x'.repeat(43));
    assert.equal(ui.calls.some(call => call.action === 'open-device-management' || call.action === 'pair'), false);
  }
});

test('reset success returns to pairing, retains explicit cloud cleanup notice, and opens only the previous Hub on request', async t => {
  const ui = mount(t, { language: 'en' }); await tick();
  const deviceId = '11111111-1111-4111-8111-111111111111';
  ui.send({ type: 'status', status: { ...online, deviceId } }); ui.$('settingsButton').click();
  const oldRead = ui.calls.at(-1); ui.$('resetCollaborationPairing').click(); const request = ui.calls.at(-1);
  assert.deepEqual(JSON.parse(JSON.stringify(request.payload)), { confirm: true, expectedHubOrigin: online.origin, expectedDeviceId: deviceId });
  ui.answer(request, { reset: { completed: true, partialFailure: false, pairingCleared: true, registrationRemoved: true, registrationPreserved: false, previousHubOrigin: online.origin, serverDeviceRecordRemoved: false, needsPairing: true } }); await tick();
  assert.equal(ui.$('pairingView').hidden, false); assert.equal(ui.$('settingsView').hidden, true);
  assert.equal(ui.$('controlEnabled').checked, false); assert.equal(ui.$('receiveEnabled').checked, false);
  assert.equal(ui.$('resetOutcome').hidden, false); assert.match(ui.$('resetMessage').textContent, /have been reset/);
  assert.match(ui.$('resetOutcome').textContent, /old device record was not removed.*new device identity.*matching name does not transfer/s);
  assert.equal(ui.calls.filter(call => ['pair', 'connect', 'open-device-management'].includes(call.action)).length, 0);
  ui.answer(oldRead, { collaboration: { paired: true, hubOrigin: online.origin, deviceId, controlEnabled: true, receiveEnabled: true, featureAvailable: true } }); await tick();
  assert.equal(ui.$('controlEnabled').checked, false); assert.equal(ui.$('receiveEnabled').checked, false);
  ui.$('openPreviousDevices').click(); const open = ui.calls.at(-1); assert.equal(open.action, 'open-device-management'); assert.deepEqual(JSON.parse(JSON.stringify(open.payload)), { origin: online.origin });
});

test('partial reset stays actionable and never claims complete reset or removal of an unknown registration', async t => {
  const ui = mount(t, { language: 'en' }); await tick(); ui.send({ type: 'status', status: online }); ui.$('settingsButton').click();
  ui.$('resetCollaborationPairing').click(); ui.answer(ui.calls.at(-1), { reset: { completed: false, partialFailure: true, code: 'UNKNOWN_REGISTRATION_PRESERVED', pairingCleared: true, registrationRemoved: false, registrationPreserved: true, serverDeviceRecordRemoved: false, needsPairing: true } }); await tick();
  assert.equal(ui.$('settingsView').hidden, false); assert.equal(ui.$('resetCollaborationPairing').disabled, false);
  assert.match(ui.$('resetMessage').textContent, /did not finish completely.*was kept/); assert.doesNotMatch(ui.$('resetMessage').textContent, /have been reset/);
  assert.equal(ui.$('resetRegistrationNotice').hidden, false); assert.match(ui.$('resetRegistrationNotice').textContent, /ownership could not be confirmed.*were kept/);
  assert.equal(ui.$('openPreviousDevices').hidden, true); assert.equal(ui.$('saveCollaboration').disabled, true);
  ui.$('resetCollaborationPairing').click(); assert.equal(ui.calls.at(-1).action, 'reset-collaboration-pairing');
});
test('editable onboarding is immediate and polling/failures preserve focus, selection and all drafts',async t=>{
  const ui=mount(t);await tick();
  assert.equal(ui.$('pairingView').hidden,false);
  ui.input('server','new.example');ui.input('deviceName','My PC');ui.input('pairingCode','c'.repeat(43));
  ui.$('server').focus();ui.$('server').setSelectionRange(3,6);
  for(const data of [{type:'status',status:{...online,paired:false}},{type:'status',error:'Slow/offline fixture'},{type:'busy',value:true},{type:'busy',value:false}])ui.send(data);
  assert.equal(ui.window.document.activeElement,ui.$('server'));assert.equal(ui.$('server').selectionStart,3);assert.equal(ui.$('server').selectionEnd,6);
  assert.equal(ui.$('server').value,'new.example');assert.equal(ui.$('deviceName').value,'My PC');assert.equal(ui.$('pairingCode').value,'c'.repeat(43));
  for(const id of ['server','deviceName','pairingCode'])assert.equal(ui.$(id).disabled,false);
  assert.equal(ui.$('pairingView').hidden,false);
});
test('declared page scripts honor the installed English preference and retain English product branding',async t=>{
  assert.deepEqual(scripts.map(script=>script.source),['desktop-locale.js','connector.js']);
  const ui=mount(t,{language:'en',deviceName:'服务器'});await tick();
  assert.equal(ui.window.document.documentElement.lang,'en');assert.equal(ui.window.document.title,'Codex Mobile Bridge');
  assert.equal(ui.window.document.querySelector('.brand strong').textContent,'Codex Mobile Bridge');
  assert.equal(ui.$('pairingHeading').textContent,'Pair this computer');assert.equal(ui.$('settingsButton').getAttribute('aria-label'),'Settings');
  assert.equal(ui.$('language').value,'en');assert.equal(ui.$('deviceName').value,'服务器');
  ui.send({type:'status',status:{...online,deviceName:'服务器'}});
  assert.equal(ui.$('computerValue').textContent,'服务器');assert.equal(ui.$('connectionHeading').textContent,'Connected');
});
test('language switching preserves initialization, drafts, focus, errors and user-name collisions without connection commands',async t=>{
  const ui=mount(t,{language:'en'});await tick();
  ui.input('server','https://draft.example');ui.input('deviceName','服务器');ui.input('pairingCode','s'.repeat(43));
  ui.$('server').focus();ui.$('server').setSelectionRange(8,13);ui.send({type:'busy',value:true,reason:'initialize'});
  const change=async language=>{ui.$('language').value=language;ui.$('language').dispatchEvent(new ui.window.Event('change'));const request=ui.calls.at(-1);assert.equal(request.action,'set-language');assert.deepEqual(JSON.parse(JSON.stringify(request.payload)),{language});ui.answer(request,{language});await tick();};
  const unchanged=()=>{assert.equal(ui.$('server').value,'https://draft.example');assert.equal(ui.$('deviceName').value,'服务器');assert.equal(ui.$('pairingCode').value,'s'.repeat(43));assert.equal(ui.window.document.activeElement,ui.$('server'));assert.equal(ui.$('server').selectionStart,8);assert.equal(ui.$('server').selectionEnd,13);};
  await change('zh-CN');unchanged();assert.equal(ui.$('pairProgress').textContent,'正在准备连接…');assert.equal(ui.$('pairButton').disabled,true);
  await change('en');unchanged();assert.equal(ui.$('pairProgress').textContent,'Preparing connection…');assert.equal(ui.$('pairButton').disabled,true);
  ui.send({type:'busy',value:false,reason:'initialize'});ui.$('openSetup').click();ui.answer(ui.calls.at(-1),'Enter an HTTPS server address without a path, account, or parameters.',false);await tick();
  await change('zh-CN');unchanged();assert.equal(ui.$('feedback').textContent,'请输入 HTTPS 服务器地址，不包含路径、账号或参数。');
  await change('en');unchanged();assert.equal(ui.$('feedback').textContent,'Enter an HTTPS server address without a path, account, or parameters.');
  ui.send({type:'status',status:{...online,deviceName:'服务器'}});await change('zh-CN');assert.equal(ui.$('computerValue').textContent,'服务器');assert.equal(ui.$('connectionHeading').textContent,'已连接');
  await change('en');ui.send({type:'status',status:{...online,deviceName:'服务器',paused:true}});assert.equal(ui.$('connectionHeading').textContent,'Disconnected');assert.equal(ui.$('computerValue').textContent,'服务器');
  assert.deepEqual([...new Set(ui.calls.map(call=>call.action))],['ready','set-language','open-web']);
});
test('failed language persistence restores the select and keeps the existing locale and drafts',async t=>{
  const ui=mount(t,{language:'en'});await tick();ui.input('deviceName','已连接');ui.input('pairingCode','f'.repeat(43));
  ui.$('language').value='zh-CN';ui.$('language').dispatchEvent(new ui.window.Event('change'));ui.answer(ui.calls.at(-1),'Fixture preference write denied',false);await tick();
  assert.equal(ui.window.document.documentElement.lang,'en');assert.equal(ui.$('language').value,'en');assert.equal(ui.$('pairingHeading').textContent,'Pair this computer');
  assert.equal(ui.$('deviceName').value,'已连接');assert.equal(ui.$('pairingCode').value,'f'.repeat(43));assert.equal(ui.$('feedback').textContent,'Fixture preference write denied');
  assert.deepEqual(ui.calls.map(call=>call.action),['ready','set-language']);
});
test('certificate validity-date guidance is localized, cleared on recovery, and yields to pause and status errors',async t=>{
  const ui=mount(t,{language:'en'});await tick();ui.send({type:'status',status:online});
  const dateError={category:'TLS_DATE',codes:['CERT_NOT_YET_VALID']};
  ui.send({type:'status',status:{...online,hubConnected:false,bridgeConnected:false,state:'waiting',hubState:'connecting',networkError:dateError}});
  assert.match(ui.$('connectionDescription').textContent,/certificate's validity dates could not be validated.*Set time automatically, then Sync now.*date and time are already correct.*server administrator/s);
  assert.doesNotMatch(ui.$('connectionDescription').textContent,/clock is definitely wrong/i);
  ui.send({type:'status',status:{...online,hubConnected:false,bridgeConnected:false,state:'waiting',hubState:'connecting',networkError:dateError,lastError:'Authentication failed'}});
  assert.equal(ui.$('connectionDescription').textContent,'Authentication failed');
  ui.send({type:'status',status:{...online,hubConnected:false,bridgeConnected:false,state:'waiting',hubState:'connecting',networkError:dateError,lastError:'服务器证书有效日期校验失败。请先在 Windows“设置 → 时间和语言 → 日期和时间”中开启自动设置时间并点击“立即同步”。若日期和时间已正确但仍失败，请联系服务器管理员检查证书。'}});
  assert.match(ui.$('connectionDescription').textContent,/Set time automatically, then Sync now/);
  ui.send({type:'status',status:{...online,paused:true,hubConnected:false,bridgeConnected:false,state:'paused',networkError:dateError}});
  assert.equal(ui.$('connectionDescription').textContent,'Automatic connection paused');
  assert.doesNotMatch(ui.$('connectionDescription').textContent,/Sync now/);
  ui.send({type:'status',status:{...online,hubConnected:false,bridgeConnected:false,state:'waiting',hubState:'connecting',networkError:{category:'TLS',codes:['CERT_AUTHORITY_INVALID']}}});
  assert.doesNotMatch(ui.$('connectionDescription').textContent,/validity dates|Sync now/);
  ui.send({type:'status',status:online});assert.doesNotMatch(ui.$('connectionDescription').textContent,/validity dates|Sync now/);
});
test('clock compatibility guidance uses sanitized codes and shows its indicator only on an active verified connection',async t=>{
  const ui=mount(t,{language:'en'});await tick();
  const clockError={category:'CLOCK',codes:['CLOCK_UNSUPPORTED']};
  ui.send({type:'status',status:{...online,hubConnected:false,bridgeConnected:false,state:'waiting',networkError:clockError}});
  assert.match(ui.$('connectionDescription').textContent,/does not support clock-compatible connections.*update the Hub.*correct system time/);
  ui.send({type:'status',status:{...online,hubConnected:false,bridgeConnected:false,state:'waiting',networkError:{category:'CLOCK',codes:['CLOCK_AUTH_FAILED']}}});
  assert.match(ui.$('connectionDescription').textContent,/server time could not be verified.*current pairing.*server version.*network connection/);
  ui.send({type:'status',status:{...online,hubConnected:false,bridgeConnected:false,state:'waiting',networkError:{category:'CLOCK',codes:['CLOCK_CERTIFICATE_INVALID']}}});
  assert.match(ui.$('connectionDescription').textContent,/did not pass trusted-time validation.*certificate and hostname/);
  ui.send({type:'status',status:{...online,clockCompatible:true}});
  assert.equal(ui.$('serverStatus').textContent,'Connected · clock compatibility verified');
  ui.send({type:'status',status:{...online,clockCompatible:true,paused:true}});
  assert.equal(ui.$('serverStatus').textContent,'Disconnected');
  ui.send({type:'status',status:{...online,clockCompatible:false}});
  assert.equal(ui.$('serverStatus').textContent,'Connected');
});
test('TLS_DATE pairing backend text is translated through desktop diagnostics',async t=>{
  const ui=mount(t,{language:'en'});await tick();ui.send({type:'status',status:online});ui.$('changeServer').click();
  ui.input('pairingCode','p'.repeat(43));ui.input('deviceName','Fixture PC');ui.$('pairingForm').dispatchEvent(new ui.window.Event('submit',{bubbles:true,cancelable:true}));
  const request=ui.calls.at(-1);
  ui.answer(request,'配对网络失败 [TLS_DATE]：服务器证书有效日期校验失败。请先在 Windows“设置 → 时间和语言 → 日期和时间”中开启自动设置时间并点击“立即同步”。若日期和时间已正确但仍失败，请联系服务器管理员检查证书。',false);await tick();
  assert.match(ui.$('feedback').textContent,/Pairing network failure \[TLS_DATE\].*Set time automatically, then Sync now.*server administrator/);
});
test('CLOCK pairing errors translate the full guidance and uncertain-outcome suffix',async t=>{
  const cases=[
    ['CLOCK_UNSUPPORTED',/does not support clock-compatible connections.*update the Hub.*correct system time.*may have reached the server.*device list.*generate new pairing information/s],
    ['CLOCK_AUTH_FAILED',/server time could not be verified.*current pairing.*server version.*network connection.*may have reached the server.*device list.*generate new pairing information/s],
    ['CLOCK_CERTIFICATE_INVALID',/certificate did not pass trusted-time validation.*certificate and hostname.*may have reached the server.*device list.*generate new pairing information/s],
  ];
  for(const [code,expected] of cases){
    const ui=mount(t,{language:'en'});await tick();ui.send({type:'status',status:online});ui.$('changeServer').click();
    ui.input('pairingCode','p'.repeat(43));ui.input('deviceName','Fixture PC');ui.$('pairingForm').dispatchEvent(new ui.window.Event('submit',{bubbles:true,cancelable:true}));
    ui.answer(ui.calls.at(-1),pairingNetworkError({code}).message,false);await tick();assert.match(ui.$('feedback').textContent,expected);
  }
});
test('bare hostname opens setup in system browser and Enter/duplicate submission consumes at most one code',async t=>{
  const ui=mount(t);await tick();ui.input('server','new.example:8443');ui.$('openSetup').click();
  assert.deepEqual(JSON.parse(JSON.stringify(ui.calls.at(-1).payload)),{origin:'https://new.example:8443',setup:true});ui.answer(ui.calls.at(-1));await tick();
  ui.input('deviceName','My PC');ui.input('pairingCode','p'.repeat(43));
  const submit=()=>ui.$('pairingForm').dispatchEvent(new ui.window.Event('submit',{bubbles:true,cancelable:true}));
  submit();submit();assert.equal(ui.calls.filter(call=>call.action==='pair').length,1);assert.equal(ui.$('pairButton').disabled,true);
  ui.send({type:'busy',value:false});submit();assert.equal(ui.calls.filter(call=>call.action==='pair').length,1);
  ui.answer(ui.calls.at(-1),'Expired code',false);await tick();assert.equal(ui.$('pairButton').disabled,false);assert.equal(ui.$('pairingCode').value,'p'.repeat(43));assert.match(ui.$('feedback').textContent,/Expired/);
});
test('replacement cancel/settings/polls retain inputs and unreadable status removes online indicators',async t=>{
  const ui=mount(t);await tick();ui.send({type:'status',status:online});
  ui.$('settingsButton').click();ui.$('changeServer').click();ui.input('server','https://new.example');ui.input('deviceName','Replacement PC');ui.input('pairingCode','r'.repeat(43));
  ui.send({type:'status',status:online});ui.$('cancelPairing').click();assert.equal(ui.$('connectionView').hidden,false);
  ui.$('settingsButton').click();ui.$('changeServer').click();assert.equal(ui.$('server').value,'https://new.example');assert.equal(ui.$('deviceName').value,'Replacement PC');assert.equal(ui.$('pairingCode').value,'r'.repeat(43));
  ui.$('cancelPairing').click();ui.send({type:'status',status:online,error:'Cannot read'});
  assert.equal(ui.$('connectionHeading').textContent,'连接状态读取失败');assert.equal(ui.$('stateMark').dataset.state,'error');assert.equal(ui.$('serverStatus').dataset.online,'false');assert.equal(ui.$('codexStatus').dataset.online,'false');
});
test('validated full JSON import fills visible fields without automatic enrollment',async t=>{
  const ui=mount(t);await tick();ui.$('pasteInformation').click();const request=ui.calls.at(-1);
  assert.equal(request.action,'paste-information');ui.answer(request,{origin:'https://import.example',name:'Imported PC',code:'j'.repeat(43)});await tick();
  assert.equal(ui.$('server').value,'https://import.example');assert.equal(ui.$('deviceName').value,'Imported PC');assert.equal(ui.$('pairingCode').value,'j'.repeat(43));assert.equal(ui.calls.some(call=>call.action==='pair'),false);
  assert.equal(ui.$('pairProgress').textContent,'已填入配对信息。');
  assert.equal(ui.$('pairButton').ownerDocument.activeElement,ui.$('pairButton'));
});

test('full information cannot replace an explicitly selected or opened Hub in either language',async t=>{
  for(const language of ['zh-CN','en'])for(const selectedBy of ['input','open-web'])await t.test(language+' '+selectedBy,async child=>{
    const ui=mount(child,{language});await tick();ui.send({type:'status',status:online});ui.$('changeServer').click();
    if(selectedBy==='input')ui.input('server','new.example/');
    else {ui.$('server').value='https://new.example';ui.$('openSetup').click();ui.answer(ui.calls.at(-1),{opened:true});await tick();}
    ui.input('deviceName','My renamed PC');ui.input('pairingCode','b'.repeat(43));ui.$('pasteInformation').click();
    ui.answer(ui.calls.at(-1),{origin:'https://old.example',name:'Old ticket name',code:'a'.repeat(43)});await tick();
    assert.equal(ui.$('server').value,selectedBy==='input'?'new.example/':'https://new.example');assert.equal(ui.$('deviceName').value,'My renamed PC');assert.equal(ui.$('pairingCode').value,'');
    assert.match(ui.$('feedback').textContent,/https:\/\/old\.example/);assert.match(ui.$('feedback').textContent,/https:\/\/new\.example/);
    assert.match(ui.$('feedback').textContent,language==='en'?/Generate new pairing information/:/重新生成配对信息/);
    const switched=language==='en'?'zh-CN':'en';ui.$('language').value=switched;ui.$('language').dispatchEvent(new ui.window.Event('change'));ui.answer(ui.calls.at(-1),{language:switched});await tick();
    assert.match(ui.$('feedback').textContent,switched==='en'?/Generate new pairing information/:/重新生成配对信息/);
    ui.$('pairingForm').dispatchEvent(new ui.window.Event('submit',{bubbles:true,cancelable:true}));assert.equal(ui.calls.some(call=>call.action==='pair'),false);
  });
});

test('matching full information permits name edits and later server edits invalidate its imported code',async t=>{
  const ui=mount(t);await tick();ui.send({type:'status',status:online});ui.$('changeServer').click();ui.input('server','new.example/');
  ui.$('pasteInformation').click();ui.answer(ui.calls.at(-1),{origin:'https://new.example',name:'Ticket PC',code:'b'.repeat(43)});await tick();
  ui.input('deviceName','Manually renamed PC');ui.send({type:'status',status:online});assert.equal(ui.$('server').value,'https://new.example');assert.equal(ui.$('pairingCode').value,'b'.repeat(43));
  ui.$('pairingForm').dispatchEvent(new ui.window.Event('submit',{bubbles:true,cancelable:true}));const request=ui.calls.at(-1);assert.equal(request.action,'pair');assert.equal(request.payload.origin,'https://new.example');assert.equal(request.payload.name,'Manually renamed PC');
  ui.answer(request,{cancelled:true});await tick();ui.input('server','third.example');assert.equal(ui.$('pairingCode').value,'');
});

test('target intent belongs to the current switch flow and cancelled imports cannot alter a later flow',async t=>{
  const ui=mount(t);await tick();ui.send({type:'status',status:online});ui.$('changeServer').click();ui.input('server','new.example');
  ui.$('pasteInformation').click();const oldRequest=ui.calls.at(-1);ui.$('cancelPairing').click();ui.$('changeServer').click();
  ui.answer(oldRequest,{origin:'https://old.example',name:'Late old ticket',code:'a'.repeat(43)});await tick();assert.equal(ui.$('server').value,'new.example');assert.notEqual(ui.$('deviceName').value,'Late old ticket');
  ui.$('pasteInformation').click();ui.answer(ui.calls.at(-1),{origin:'https://third.example',name:'New flow ticket',code:'c'.repeat(43)});await tick();
  assert.equal(ui.$('server').value,'https://third.example');assert.equal(ui.$('deviceName').value,'New flow ticket');assert.equal(ui.$('pairingCode').value,'c'.repeat(43));assert.equal(ui.calls.some(call=>call.action==='pair'),false);
});
test('partial enrollment retry remains connect-only until explicit recovery succeeds',async t=>{
  const ui=mount(t);await tick();ui.send({type:'status',status:{...online,hubConnected:false,bridgeConnected:false},warning:'Pending background registration'});
  ui.$('retryButton').click();assert.equal(ui.calls.at(-1).action,'connect');ui.answer(ui.calls.at(-1),'Try again',false);await tick();assert.equal(ui.$('retryButton').hidden,false);
  ui.$('retryButton').click();ui.answer(ui.calls.at(-1),{recoveryCompleted:false,paused:true});await tick();assert.match(ui.$('feedback').textContent,/Pending/);
  ui.$('retryButton').click();ui.answer(ui.calls.at(-1),{recoveryCompleted:true,paused:false});await tick();assert.equal(ui.$('feedback').hidden,true);assert.equal(ui.calls.filter(call=>call.action==='pair').length,0);assert.equal(ui.calls.filter(call=>call.action==='disconnect').length,0);
});
test('cached update errors yield to local and native checking and manual recovery clears them in both languages',async t=>{
  for(const language of ['zh-CN','en']) {
    const ui=mount(t,{language});await tick();
    const cached={currentVersion:'2.0.1',automatic:true,status:'error',error:'官方稳定版本信息无效。'};
    ui.send({type:'update',update:cached});
    assert.match(ui.$('updateMessage').textContent,language==='en'?/Official stable/:/官方稳定/);
    ui.$('checkUpdate').click();const request=ui.calls.at(-1);
    assert.match(ui.$('updateMessage').textContent,language==='en'?/Checking/:/正在检查/);
    ui.send({type:'update',checking:true});
    assert.doesNotMatch(ui.$('updateMessage').textContent,/Official stable|官方稳定/);
    const count=ui.calls.length;ui.$('checkUpdate').click();assert.equal(ui.calls.length,count);
    ui.answer(request,{update:{...cached,error:'无法连接官方更新服务，请检查网络或 VPN，恢复后重新检查。'}});await tick();
    // The native transient remains authoritative until completion is posted.
    assert.match(ui.$('updateMessage').textContent,language==='en'?/Checking/:/正在检查/);
    ui.send({type:'update',checking:false,update:{...cached,error:'无法连接官方更新服务，请检查网络或 VPN，恢复后重新检查。'}});
    assert.match(ui.$('updateMessage').textContent,/VPN/);
    ui.$('checkUpdate').click();const retry=ui.calls.at(-1);assert.equal(retry.payload.manual,true);
    assert.match(ui.$('updateMessage').textContent,language==='en'?/Checking/:/正在检查/);
    const recovered={currentVersion:'2.0.1',latestVersion:'2.0.2',available:true,automatic:true,status:'available',error:null};
    ui.send({type:'update',checking:false,update:recovered});ui.answer(retry,{update:recovered});await tick();
    assert.match(ui.$('updateMessage').textContent,language==='en'?/new version/:/发现新版本/);assert.equal(ui.$('checkUpdate').disabled,false);
    ui.send({type:'update',checking:true});assert.match(ui.$('updateMessage').textContent,language==='en'?/Checking/:/正在检查/);
    ui.send({type:'update',checking:false,error:'已有更新操作正在进行，请稍后重试。'});
    assert.match(ui.$('updateMessage').textContent,language==='en'?/in progress.*Try again/:/已有更新操作.*重试/);
  }
});

test('update failure and download controls remain independent of pairing drafts and connection errors',async t=>{
  const ui=mount(t,{language:'en'});await tick();ui.send({type:'status',status:online,error:'Status fixture error'});
  ui.$('settingsButton').click();ui.$('changeServer').click();ui.input('server','draft.example');ui.input('pairingCode','u'.repeat(43));ui.$('settingsButton').click();
  ui.$('checkUpdate').click();const check=ui.calls.at(-1);assert.equal(check.action,'check-update');assert.equal(check.payload.manual,true);
  assert.equal(ui.$('server').disabled,false);assert.equal(ui.$('pairButton').disabled,false);
  ui.answer(check,'Offline update fixture',false);await tick();assert.equal(ui.$('updateMessage').textContent,'Offline update fixture');assert.equal(ui.$('feedback').textContent,'Status fixture error');assert.equal(ui.$('server').value,'draft.example');
  ui.send({type:'update',update:{currentVersion:'1.0.0',latestVersion:'1.0.1',available:true,automatic:true,status:'available',lastCheckedAt:'2026-10-03T00:00:00Z'}});
  assert.equal(ui.$('downloadUpdate').hidden,false);ui.$('downloadUpdate').click();const download=ui.calls.at(-1);assert.equal(download.action,'download-update');assert.deepEqual(Object.keys(download.payload),[]);
  ui.answer(download,{update:{currentVersion:'1.0.0',latestVersion:'1.0.1',available:true,automatic:true,status:'ready'}});await tick();
  ui.$('automaticUpdates').click();const preference=ui.calls.at(-1);assert.equal(preference.action,'update-preferences');assert.equal(preference.payload.automatic,false);
  ui.answer(preference,{update:{automatic:false,status:'idle'}});await tick();assert.equal(ui.$('automaticUpdates').checked,false);
});
