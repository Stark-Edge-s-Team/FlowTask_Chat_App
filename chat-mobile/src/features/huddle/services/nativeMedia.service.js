import {NativeModules,Platform,PermissionsAndroid,NativeEventEmitter,DeviceEventEmitter} from 'react-native';
import {releaseStream} from './releaseStream';

let runtime=null,audio=null;
let iosPicker=null,pendingCapture=null;
let audioRouteSubs=[],nativeAudioDevices=new Set(['EARPIECE','SPEAKER_PHONE']),taskRemovedSub=null,desiredMicrophoneMute=false,audioRouteListener=null;

function parseAudioDeviceList(raw){
  if(Array.isArray(raw))return raw;
  if(typeof raw==='string'){
    try{const parsed=JSON.parse(raw);if(Array.isArray(parsed))return parsed;}catch{}
  }
  return [];
}

function buildAudioRouteState(devices,selectedDevice){
  const hasBluetooth=devices.has('BLUETOOTH');
  const hasWired=devices.has('WIRED_HEADSET');
  const hasHeadphone=hasBluetooth || hasWired;
  const availableAudioRoutes=hasHeadphone?['headphone','earpiece','speaker']:['earpiece','speaker'];
  let audioRoute='earpiece';
  let audioRouteType='earpiece';
  if(selectedDevice==='SPEAKER_PHONE'){audioRoute='speaker';audioRouteType='speaker';}
  else if(selectedDevice==='BLUETOOTH'){audioRoute='headphone';audioRouteType='bluetooth';}
  else if(selectedDevice==='WIRED_HEADSET'){audioRoute='headphone';audioRouteType='wired';}
  else if(hasHeadphone && selectedDevice!=='EARPIECE'){audioRoute='headphone';audioRouteType=hasBluetooth?'bluetooth':'wired';}
  return {availableAudioRoutes,audioRoute,audioRouteType,audioDeviceName:null,speaker:audioRoute==='speaker'};
}

function normalizeNativeRouteState(nativeState){
  if(!nativeState || typeof nativeState!=='object')return null;
  const rawRoute=nativeState.route;
  const rawAvailable=Array.isArray(nativeState.availableRoutes)?nativeState.availableRoutes:[];
  const hasBluetooth=rawAvailable.includes('bluetooth') || rawRoute==='bluetooth';
  const hasWired=rawAvailable.includes('wired') || rawRoute==='wired';
  const hasHeadphone=hasBluetooth || hasWired;
  const availableAudioRoutes=hasHeadphone?['headphone','earpiece','speaker']:['earpiece','speaker'];
  let audioRoute='earpiece';
  let audioRouteType='earpiece';
  if(rawRoute==='speaker'){audioRoute='speaker';audioRouteType='speaker';}
  else if(rawRoute==='bluetooth'){audioRoute='headphone';audioRouteType='bluetooth';}
  else if(rawRoute==='wired'){audioRoute='headphone';audioRouteType='wired';}
  const deviceName=typeof nativeState.deviceName==='string' && nativeState.deviceName.trim()?nativeState.deviceName.trim():null;
  return {availableAudioRoutes,audioRoute,audioRouteType,audioDeviceName:deviceName,speaker:audioRoute==='speaker'};
}

function refreshNativeAudioRoute(){
  const getState=NativeModules.TaskChatHuddle?.getAudioRouteState;
  if(typeof getState!=='function' || typeof audioRouteListener!=='function')return;
  Promise.resolve(getState()).then(state=>{
    const normalized=normalizeNativeRouteState(state);
    if(normalized && typeof audioRouteListener==='function')audioRouteListener(normalized);
  }).catch(()=>{});
}
export function setIOSScreenPickerHandle(handle){iosPicker=handle;}
export function ensureNativeCalling(){
  if(runtime)return runtime;
  if(!NativeModules.WebRTCModule)throw new Error('Calling requires the updated TaskChat native build. It is not available in Expo Go.');
  runtime=require('react-native-webrtc');runtime.registerGlobals();
  return runtime;
}
export async function microphonePermission(){
  ensureNativeCalling();
  if(Platform.OS==='android'){
    const result=await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);
    if(result!==PermissionsAndroid.RESULTS.GRANTED)throw Object.assign(new Error('Allow microphone access in Settings to speak in this Huddle.'),{name:'NotAllowedError'});
  }
}
export async function cameraPermission(){
  ensureNativeCalling();
  if(Platform.OS==='android'){
    const result=await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.CAMERA);
    if(result!==PermissionsAndroid.RESULTS.GRANTED)throw Object.assign(new Error('Allow camera access in Settings to show your video in this Huddle.'),{name:'NotAllowedError'});
    return;
  }
  if(Platform.OS==='ios'){
    try{
      const expoCamera=require('expo-camera');
      const requestPerm=expoCamera?.Camera?.requestCameraPermissionsAsync;
      if(typeof requestPerm==='function'){
        const res=await requestPerm();
        if(res && res.status==='denied'){
          throw Object.assign(new Error('Allow camera access in Settings to show your video in this Huddle.'),{name:'NotAllowedError'});
        }
      }
    }catch(error){
      if(error?.name==='NotAllowedError')throw error;
      // If expo-camera isn't linked in a bare test environment, fall through to WebRTC's native prompt.
    }
  }
}
function clearAudioRouteSubs(){
  for(const sub of audioRouteSubs){try{sub?.remove?.();}catch{}}
  audioRouteSubs=[];
}

export function nativeCallAudio(speakerEnabled=false,onAudioRouteChange){
  if(!NativeModules.InCallManager)return;
  clearAudioRouteSubs();
  audioRouteListener=typeof onAudioRouteChange==='function'?onAudioRouteChange:null;
  nativeAudioDevices=new Set(['EARPIECE','SPEAKER_PHONE']);
  audio=require('react-native-incall-manager').default;
  const emitRoute=(selected)=>{
    if(typeof audioRouteListener==='function'){
      audioRouteListener(buildAudioRouteState(nativeAudioDevices,selected));
    }
    refreshNativeAudioRoute();
  };
  if(NativeModules.TaskChatHuddle && typeof NativeEventEmitter==='function'){
    const huddleEmitter=new NativeEventEmitter(NativeModules.TaskChatHuddle);
    if(typeof huddleEmitter?.addListener==='function'){
      audioRouteSubs.push(
        huddleEmitter.addListener('taskchat:huddle-audio-route',state=>{
          const normalized=normalizeNativeRouteState(state);
          if(normalized && typeof audioRouteListener==='function')audioRouteListener(normalized);
        }),
      );
    }
  }
  const emitter=Platform.OS==='ios'?new NativeEventEmitter(NativeModules.InCallManager):DeviceEventEmitter;
  if(typeof emitter?.addListener==='function'){
    if(Platform.OS==='android'){
      audioRouteSubs.push(
        emitter.addListener('onAudioDeviceChanged',event=>{
          const list=parseAudioDeviceList(event?.availableAudioDeviceList);
          if(list.length)nativeAudioDevices=new Set(list);
          emitRoute(event?.selectedAudioDevice);
        })
      );
    }
    audioRouteSubs.push(
      emitter.addListener('WiredHeadset',event=>{
        if(event?.isPlugged){
          nativeAudioDevices.add('WIRED_HEADSET');
          emitRoute('WIRED_HEADSET');
        }else{
          nativeAudioDevices.delete('WIRED_HEADSET');
          emitRoute(nativeAudioDevices.has('BLUETOOTH')?'BLUETOOTH':'EARPIECE');
        }
      }),
    );
  }
  audio.start({media:'audio',auto:true});
  audio.setForceSpeakerphoneOn(speakerEnabled?true:null);
  audio.setMicrophoneMute?.(desiredMicrophoneMute);
  refreshNativeAudioRoute();
  audio.getIsWiredHeadsetPluggedIn?.().then(res=>{
    if(res?.isWiredHeadsetPluggedIn){
      nativeAudioDevices.add('WIRED_HEADSET');
      if(!speakerEnabled)emitRoute('WIRED_HEADSET');
    }
  }).catch(()=>{});
}
export async function startNativeCallLifetime(microphone,onTaskRemoved){
  if(!NativeModules.TaskChatHuddle)throw new Error('Install the updated native TaskChat build to enable background calling.');
  taskRemovedSub?.remove?.();
  taskRemovedSub=null;
  if(typeof onTaskRemoved==='function' && Platform.OS==='android'){
    const emitter=typeof NativeEventEmitter==='function'?new NativeEventEmitter(NativeModules.TaskChatHuddle):DeviceEventEmitter;
    if(typeof emitter?.addListener==='function'){
      taskRemovedSub=emitter.addListener('taskchat:huddle-task-removed',()=>{onTaskRemoved();});
    }
  }
  await NativeModules.TaskChatHuddle.start(Boolean(microphone));
}
export function setHuddleAudioRoute(route){
  if(!audio)return;
  if(route==='speaker'){
    audio.setForceSpeakerphoneOn(true);
    audio.chooseAudioRoute?.('SPEAKER_PHONE')?.catch?.(()=>{});
  }else if(route==='headphone'){
    audio.setForceSpeakerphoneOn(null);
    const preferred=nativeAudioDevices.has('BLUETOOTH')?'BLUETOOTH':'WIRED_HEADSET';
    audio.chooseAudioRoute?.(preferred)?.catch?.(()=>{});
  }else{
    audio.setForceSpeakerphoneOn(false);
    audio.chooseAudioRoute?.('EARPIECE')?.catch?.(()=>{});
  }
  if(typeof NativeModules.TaskChatHuddle?.setAudioRoute==='function'){
    Promise.resolve(NativeModules.TaskChatHuddle.setAudioRoute(route)).then(state=>{
      const normalized=normalizeNativeRouteState(state);
      if(normalized && typeof audioRouteListener==='function')audioRouteListener(normalized);
    }).catch(()=>{refreshNativeAudioRoute();});
  }else{
    refreshNativeAudioRoute();
  }
}
export function setHuddleSpeaker(enabled){
  if(enabled){setHuddleAudioRoute('speaker');return;}
  audio?.setForceSpeakerphoneOn(null);
  refreshNativeAudioRoute();
}
export function setHuddleMicrophoneMute(muted){desiredMicrophoneMute=Boolean(muted);audio?.setMicrophoneMute?.(desiredMicrophoneMute);}
export function stopIOSScreenBroadcast(){if(Platform.OS==='ios')NativeModules.TaskChatHuddle?.stopBroadcast?.();}
export function stopNativeCallAudio(){clearAudioRouteSubs();audioRouteListener=null;desiredMicrophoneMute=false;taskRemovedSub?.remove?.();taskRemovedSub=null;nativeAudioDevices=new Set(['EARPIECE','SPEAKER_PHONE']);pendingCapture?.();NativeModules.TaskChatHuddle?.stop();audio?.setMicrophoneMute?.(false);audio?.stop();audio=null;}
export function nativeCaptureDevices(){
  const rtc=ensureNativeCalling();
  if(Platform.OS==='ios')return {
    getUserMedia:constraints=>rtc.mediaDevices.getUserMedia(constraints),
    getDisplayMedia:()=>captureIOSScreen(rtc),
  };
  return rtc.mediaDevices;
}
export function getNativeVideoView(){return NativeModules.WebRTCModule?ensureNativeCalling().RTCView:null;}
export function getIOSScreenPicker(){return Platform.OS==='ios' && NativeModules.WebRTCModule?ensureNativeCalling().ScreenCapturePickerView:null;}
async function captureIOSScreen(rtc){
  if(!iosPicker || !NativeModules.TaskChatHuddle || !NativeModules.ScreenCapturePickerViewManager)throw new Error('Install the latest signed TaskChat build with its screen-sharing extension.');
  if(pendingCapture)throw new Error('Screen sharing is already opening.');
  let stream,subscription,timer,cancelled=false;
  const started=new Promise((resolve,reject)=>{
    subscription=new NativeEventEmitter(NativeModules.TaskChatHuddle).addListener('taskchat:huddle-broadcast',event=>event.started?resolve():reject(new Error('Screen sharing ended.')));
    pendingCapture=()=>{cancelled=true;reject(Object.assign(new Error('Screen sharing cancelled.'),{name:'NotAllowedError'}));};
    timer=setTimeout(pendingCapture,90000);
  });
  // Install the rejection handler before awaiting native capture permissions.
  started.catch(()=>{});
  try{
    stream=await rtc.mediaDevices.getDisplayMedia({video:true,audio:false});
    if(cancelled)throw Object.assign(new Error('Screen sharing cancelled.'),{name:'NotAllowedError'});
    NativeModules.ScreenCapturePickerViewManager.show(iosPicker);
    await started;
    return stream;
  }catch(error){releaseStream(stream);NativeModules.TaskChatHuddle.stopBroadcast?.();throw error;}
  finally{clearTimeout(timer);subscription?.remove();pendingCapture=null;}
}
