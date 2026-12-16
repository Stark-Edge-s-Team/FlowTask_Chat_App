import {Platform} from 'react-native';
import {releaseStream} from '../features/huddle/services/releaseStream';
import {HuddleMediaManager} from '../features/huddle/services/media.service';
import {mediaError} from '../features/huddle/utils/huddle.errors';
import {huddleLogger} from '../features/huddle/utils/huddle.logger';
import {sendHuddleRequest as audioRequest} from './huddleRequest';
import {useHuddleStore} from '../stores/huddleStore';
import {useHuddleAudioStore} from '../stores/huddleAudioStore';
import {HuddleAudioController} from './HuddleAudioController';
import {HuddleSfuController} from './HuddleSfuController';
import {ensureNativeCalling,nativeCallAudio,stopNativeCallAudio,stopIOSScreenBroadcast,setHuddleMicrophoneMute,nativeCaptureDevices,microphonePermission,cameraPermission,startNativeCallLifetime} from '../features/huddle/services/nativeMedia.service';
import {createMobileScreenShareMetadata,getScreenCaptureConstraints,prepareScreenTrack} from '../features/huddle/services/screenQuality.service';


const microphone=new HuddleMediaManager();
let starting=null;
let audioEpoch=0,renewTimer=null,restarting=null,muteQueue=Promise.resolve(),activeScreenShare=null,cameraPausedForBackground=false;
const update=patch=>{
  if(Object.hasOwn(patch,'localScreenStream') && !patch.localScreenStream){

    globalThis.electronAPI?.setHuddleScreenSharing?.(false);
  }
  if(Object.hasOwn(patch,'muted')){
    setHuddleMicrophoneMute(patch.muted);
  }
  useHuddleAudioStore.getState().update(patch);
};
const controllerOptions={
  send:(action,payload)=>audioRequest(action,payload),onUpdate:update,
  onScreenStopped:channelId=>{const session=useHuddleStore.getState().session;if(session?.channelId!==channelId)return;audioRequest('screen-state',{channelId,sharing:false}).then(data=>{if(useHuddleStore.getState().session?.id===session.id)useHuddleStore.getState().ingest(channelId,data.state);}).catch(error=>{if(useHuddleStore.getState().session?.id===session.id)update({error:error.message});});},
  onLocalEnded:channelId=>{
    const session=useHuddleStore.getState().session;
    if(session?.channelId!==channelId)return;
    // Device loss changes only the microphone. Keep camera, screen and remote
    // audio running; the next explicit Unmute can attach a replacement input.
    controller.setMuted(true);
    update({joinWithoutMicrophone:true,withoutMicrophone:true,error:'Microphone disconnected. You remain in listen-only mode. Connect a microphone and click Unmute to speak.'});
    audioRequest('audio-state',{channelId,muted:true}).then(data=>{
      if(useHuddleStore.getState().session?.id===session.id)useHuddleStore.getState().ingest(channelId,data.state);
    }).catch(error=>{if(useHuddleStore.getState().session?.id===session.id)update({error:error.message});});
  },
};
let controller=null;
function ensureController(){ensureNativeCalling();if(!controller)controller=new HuddleAudioController(controllerOptions);return controller;}
function selectController(mode){
  if((controller.mediaMode || 'p2p')===mode)return;
  const stream=controller?.stream,context=controller?.context,muted=controller.muted;
  controller.stream=null;controller?.stop();
  controller=mode==='sfu'?new HuddleSfuController(controllerOptions):new HuddleAudioController(controllerOptions);
  if(stream && context){controller.begin({stream,channelId:context.channelId,sessionId:context.sessionId});controller.setMuted(muted);}
}

function currentSession(session,epoch) {
  return epoch===audioEpoch && useHuddleStore.getState().session?.id===session.id;
}

async function captureCameraStream(facing='user') {
  await cameraPermission();
  const captureDevices=nativeCaptureDevices();
  const getUserMedia=captureDevices?.getUserMedia
    ?constraints=>captureDevices.getUserMedia(constraints)
    :constraints=>navigator.mediaDevices.getUserMedia(constraints);
  const baseVideo={width:{ideal:640},height:{ideal:360},frameRate:{ideal:24,max:30}};
  try{
    return await getUserMedia({audio:false,video:{...baseVideo,facingMode:facing}});
  }catch(error){
    if(error?.name==='NotAllowedError')throw error;
    try{
      return await getUserMedia({audio:false,video:{facingMode:facing}});
    }catch(fallbackError){
      if(fallbackError?.name==='NotAllowedError')throw fallbackError;
      return await getUserMedia({audio:false,video:true});
    }
  }
}

function scheduleRenewal(expiresAt,renewAfterMs) {
  clearTimeout(renewTimer);
  renewTimer=setTimeout(async()=>{
    const context=controller?.context,epoch=audioEpoch;
    if(!context)return;
    try {
      const config=await audioRequest('audio-config',{channelId:context.channelId});
      if(epoch!==audioEpoch || controller?.context?.sessionId!==context.sessionId)return;
      if(useHuddleAudioStore.getState().error)update({error:null,errorCode:null});
      await controller.updateConfiguration(config);scheduleRenewal(config.mediaExpiresAt || config.expiresAt,config.mediaRenewAfterMs);
    } catch(error){
      if(epoch!==audioEpoch || controller?.context?.sessionId!==context.sessionId)return;
      // A single lost renewal response must not strand a still-valid media
      // lease. Never extend authorization locally or retry revoked access.
      const stillValid=!['FORBIDDEN','NOT_FOUND','UNAUTHORIZED'].includes(error.code) && Number.isFinite(expiresAt) && Date.now()<expiresAt*1000-2000;
      if(stillValid) {
        scheduleRenewal(expiresAt,2000);
      } else {
        update({error:error.message,errorCode:error.code});
      }
    }
  },Number.isFinite(renewAfterMs)?Math.max(1000,Math.min(renewAfterMs,40000)):Math.max(1000,(expiresAt-Math.floor(Date.now()/1000)-20)*1000));
}

export function startHuddleAudio(channelId,session) {
  if(starting?.sessionId===session.id)return starting.promise;
  if(controller?.context?.sessionId===session.id && controller?.stream)return Promise.resolve();
  const promise=beginHuddleAudio(channelId,session);
  const operation={sessionId:session.id,promise};starting=operation;
  promise.finally(()=>{if(starting===operation)starting=null;}).catch(()=>{});
  return promise;
}

function handleNativeTaskRemoved(){
  const active=useHuddleStore.getState().session;
  if(active?.channelId){
    useHuddleStore.getState().act('leave',active.channelId);
    return;
  }
  stopHuddleAudio();
}

export async function pauseHuddleCameraForBackground(){
  const session=useHuddleStore.getState().session,epoch=audioEpoch;
  if(Platform.OS!=='ios' || !session || !controller?.cameraStream)return;
  cameraPausedForBackground=true;
  controller.cameraStream.getTracks().forEach(t=>{t.enabled=false;});
  try{
    const data=await audioRequest('camera-state',{channelId:session.channelId,enabled:false});
    if(currentSession(session,epoch))useHuddleStore.getState().ingest(session.channelId,data.state);
  }catch(error){
    huddleLogger.debug('CAMERA_BACKGROUND_PAUSE_ERROR',{message:error.message});
  }
}

export async function refreshHuddleCamera(){
  const session=useHuddleStore.getState().session,epoch=audioEpoch;
  if(!session || !controller?.cameraStream || useHuddleAudioStore.getState().cameraBusy)return;
  const wasPausedForBackground=cameraPausedForBackground;
  cameraPausedForBackground=false;
  const facing=useHuddleAudioStore.getState().cameraFacing || 'user';
  update({cameraBusy:true,error:null});let stream;
  try{
    if(Platform.OS==='ios')await new Promise(resolve=>setTimeout(resolve,250));
    if(!currentSession(session,epoch) || !controller?.cameraStream)return;
    // Stop existing camera capture before reopening so iOS AVCaptureSession does not conflict.
    controller.cameraStream.getTracks().forEach(t=>{t.onended=null;t.stop();});
    try{
      stream=await captureCameraStream(facing);
    }catch(firstError){
      if(Platform.OS!=='ios' || !currentSession(session,epoch) || !controller?.cameraStream)throw firstError;
      // iOS can still be clearing background AVCaptureSession interruption right as AppState becomes 'active'.
      await new Promise(resolve=>setTimeout(resolve,400));
      if(!currentSession(session,epoch) || !controller?.cameraStream)return;
      stream=await captureCameraStream(facing);
    }
    if(!currentSession(session,epoch) || !controller?.cameraStream){releaseStream(stream);return;}
    const track=stream.getVideoTracks()[0];
    if(track)track.enabled=true;
    update({localCameraStream:stream});
    await controller.setCamera(stream);
    if(!currentSession(session,epoch)){releaseStream(stream);return;}
    if(wasPausedForBackground){
      const state=await audioRequest('camera-state',{channelId:session.channelId,enabled:true});
      if(currentSession(session,epoch))useHuddleStore.getState().ingest(session.channelId,state.state);
    }
    if(track)track.onended=()=>{if(currentSession(session,epoch))toggleHuddleCamera();};
  }catch(error){
    releaseStream(stream);
    if(currentSession(session,epoch)){
      huddleLogger.debug('CAMERA_FOREGROUND_REFRESH_ERROR',{message:error.message});
      if(wasPausedForBackground){
        update({localCameraStream:null});
        controller?.setCamera?.(null).catch(()=>{});
      }
    }
  }finally{if(currentSession(session,epoch))update({cameraBusy:false});}
}

async function beginHuddleAudio(channelId,session) {
  const epoch=audioEpoch;
  ensureController();nativeCallAudio(Boolean(useHuddleAudioStore.getState().speaker),routeState=>update(routeState));
  update({connection:useHuddleAudioStore.getState().joinWithoutMicrophone?'preparing':'requesting-microphone',error:null,errorCode:null});
  let stream;
  try {
    const {inputDeviceId,startMuted,joinWithoutMicrophone}=useHuddleAudioStore.getState();
    if(joinWithoutMicrophone){await startNativeCallLifetime(false,handleNativeTaskRemoved);stream=new MediaStream();}
    else {
      await microphonePermission();
      if(!currentSession(session,epoch))return;
      await startNativeCallLifetime(true,handleNativeTaskRemoved);
      if(!currentSession(session,epoch))return;
      stream=await microphone.getLocalAudioStream({deviceId:inputDeviceId,onFallback:()=>update({inputDeviceId:''})});
    }
    if(!currentSession(session,epoch)){releaseStream(stream);return;}
    controller.begin({stream,channelId,sessionId:session.id});
    const muted=joinWithoutMicrophone || startMuted;
    controller.setMuted(muted);
    update({withoutMicrophone:Boolean(joinWithoutMicrophone)});
    const data=await audioRequest('audio-ready',{channelId,muted});
    if(!currentSession(session,epoch))return;
    useHuddleStore.getState().ingest(channelId,data.state);
    selectController(data.mediaMode || 'p2p');await controller.configure(data);if(!currentSession(session,epoch))return;scheduleRenewal(data.mediaExpiresAt || data.expiresAt,data.mediaRenewAfterMs);
    update({invitation:data.state?.invitation || null});
  } catch(error) {
    if(currentSession(session,epoch)) {
      stopHuddleAudio();
      const failure=mediaError(error);
      update({error:failure.message,errorCode:failure.code});throw failure;
    }
    releaseStream(stream);
  }
}

export function stopHuddleAudio() {
  audioEpoch++;starting=null;restarting=null;activeScreenShare=null;cameraPausedForBackground=false;microphone.stopLocalStream({stopTracks:microphone.stream!==controller?.stream});stopNativeCallAudio();huddleLogger.debug('CLEANUP');clearTimeout(renewTimer);renewTimer=null;controller?.stop();
  update({speaker:false,audioRoute:'earpiece',audioRouteType:'earpiece',audioDeviceName:null,availableAudioRoutes:['earpiece','speaker'],deafened:false,playbackBlocked:false,invitation:null,withoutMicrophone:false,micBusy:false,cameraBusy:false,cameraFacing:'user',screenBusy:false,reconnectDeadline:null});
}

export async function retryHuddleAudio() {
  if(restarting)return false;
  const session=useHuddleStore.getState().session;if(!session)return false;
  const epoch=audioEpoch,token=Symbol('audio-restart');restarting=token;
  try {
    if(!controller?.stream){await startHuddleAudio(session.channelId,session);return currentSession(session,epoch);}
    controller?.pause();
    let data=await audioRequest('audio-ready',{channelId:session.channelId,muted:controller.muted});
    if(!currentSession(session,epoch))return false;
    if(controller.cameraStream){
      const liveCamera=controller.cameraStream.getVideoTracks().some(t=>t.readyState!=='ended');
      if(!liveCamera){
        try{
          const freshCamera=await captureCameraStream(useHuddleAudioStore.getState().cameraFacing || 'user');
          if(!currentSession(session,epoch)){releaseStream(freshCamera);return false;}
          releaseStream(controller.cameraStream);
          controller.cameraStream=freshCamera;
          update({localCameraStream:freshCamera});
        }catch{}
      }
      await audioRequest('camera-state',{channelId:session.channelId,enabled:true});data=await audioRequest('audio-config',{channelId:session.channelId});if(!currentSession(session,epoch))return false;
    }
    if(controller.screenStream){
      const liveScreen=controller.screenStream.getVideoTracks().some(t=>t.readyState!=='ended');
      if(liveScreen){activeScreenShare=activeScreenShare || createMobileScreenShareMetadata();await audioRequest('screen-state',{channelId:session.channelId,sharing:true,screenShare:activeScreenShare});data=await audioRequest('audio-config',{channelId:session.channelId});if(!currentSession(session,epoch))return false;}
      else{const shareId=activeScreenShare?.id;activeScreenShare=null;await controller.setScreen(null);stopIOSScreenBroadcast();await audioRequest('screen-state',{channelId:session.channelId,sharing:false,...(shareId?{shareId}:{})}).catch(()=>{});}
    }
    useHuddleStore.getState().ingest(session.channelId,data.state);
    selectController(data.mediaMode || 'p2p');controller.restoreTracks();await controller.configure(data);if(!currentSession(session,epoch))return false;scheduleRenewal(data.mediaExpiresAt || data.expiresAt,data.mediaRenewAfterMs);
    return true;
  } catch(error){if(currentSession(session,epoch))update({connection:'failed',error:error.message});return false;}
  finally {if(restarting===token)restarting=null;}
}

export async function toggleHuddleMute() {
  const session=useHuddleStore.getState().session;if(!session || useHuddleAudioStore.getState().micBusy)return;
  if(starting?.sessionId===session.id){try{await starting.promise;}catch{return;}}
  if(!controller?.context || controller.context.sessionId!==session.id)return;
  if(!controller?.stream?.getAudioTracks().some(track=>track.readyState!=='ended')) {
    const epoch=audioEpoch;let stream;update({micBusy:true,error:null});
    try {
      const inputDeviceId=useHuddleAudioStore.getState().inputDeviceId;
      await microphonePermission();
      if(!currentSession(session,epoch))return;
      await startNativeCallLifetime(true,handleNativeTaskRemoved);
      if(!currentSession(session,epoch))return;
      stream=await microphone.getLocalAudioStream({deviceId:inputDeviceId,onFallback:()=>update({inputDeviceId:''})});
      if(!currentSession(session,epoch)){releaseStream(stream);return;}
      await controller.setMicrophone(stream);
      if(!currentSession(session,epoch)){releaseStream(stream);return;}
      update({withoutMicrophone:false,joinWithoutMicrophone:false,startMuted:false});controller.setMuted(false);
      const data=await audioRequest('audio-state',{channelId:session.channelId,muted:false});
      if(currentSession(session,epoch))useHuddleStore.getState().ingest(session.channelId,data.state);
    } catch(error){releaseStream(stream);if(currentSession(session,epoch)){controller.setMuted(true);update({error:error.name==='NotAllowedError'?'Microphone access was denied. Allow Microphone in your device settings and try again.':error.message});}}
    finally {if(currentSession(session,epoch))update({micBusy:false});}
    return;
  }
  const muted=!controller.muted,epoch=audioEpoch;controller.setMuted(muted);
  muteQueue=muteQueue.then(async()=>{
    if(!currentSession(session,epoch))return;
    const data=await audioRequest('audio-state',{channelId:session.channelId,muted});
    if(currentSession(session,epoch))useHuddleStore.getState().ingest(session.channelId,data.state);
  }).catch(error=>{if(currentSession(session,epoch)){if(!muted)controller.setMuted(true);update({error:error.message});}});
  await muteQueue;
}

export async function toggleHuddleCamera() {
  const session=useHuddleStore.getState().session,epoch=audioEpoch;
  if(!session || useHuddleAudioStore.getState().cameraBusy)return;
  ensureController();
  update({cameraBusy:true,error:null});let stream;
  try {
    if(controller.cameraStream){
      cameraPausedForBackground=false;
      controller.cameraStream.getTracks().forEach(track=>{track.onended=null;});
      update({localCameraStream:null,cameraFacing:'user'});
      await controller.setCamera(null);
      const data=await audioRequest('camera-state',{channelId:session.channelId,enabled:false});
      if(currentSession(session,epoch))useHuddleStore.getState().ingest(session.channelId,data.state);
      return;
    }
    const facing=useHuddleAudioStore.getState().cameraFacing || 'user';
    stream=await captureCameraStream(facing);
    if(!currentSession(session,epoch)){releaseStream(stream);return;}
    const track=stream.getVideoTracks()[0];
    if(track)track.enabled=true;
    // Show local camera preview immediately after capture; rollback in catch if signaling/produce fails.
    update({localCameraStream:stream});
    const state=await audioRequest('camera-state',{channelId:session.channelId,enabled:true});
    if(!currentSession(session,epoch)){releaseStream(stream);update({localCameraStream:controller?.cameraStream || null});return;}
    if(controller.mediaMode==='sfu'){const config=await audioRequest('audio-config',{channelId:session.channelId});if(!currentSession(session,epoch)){releaseStream(stream);update({localCameraStream:controller?.cameraStream || null});return;}await controller.updateConfiguration(config);}
    await controller.setCamera(stream);
    if(!currentSession(session,epoch)){releaseStream(stream);return;}
    useHuddleStore.getState().ingest(session.channelId,state.state);
    if(track)track.onended=()=>{if(currentSession(session,epoch))toggleHuddleCamera();};
  } catch(error){
    releaseStream(stream);
    if(currentSession(session,epoch)){
      update({localCameraStream:controller?.cameraStream || null});
      audioRequest('camera-state',{channelId:session.channelId,enabled:false}).catch(()=>{});
      update({error:error.name==='NotAllowedError'?'Camera access was denied. Allow Camera in your device settings and try again.':error.name==='NotFoundError'?'No camera was found. Connect a camera and try again.':error.message});
    }
  } finally {if(currentSession(session,epoch))update({cameraBusy:false});}
}

export async function switchHuddleCamera() {
  const session=useHuddleStore.getState().session,epoch=audioEpoch;
  if(!session || !controller?.cameraStream || useHuddleAudioStore.getState().cameraBusy)return;
  const currentFacing=useHuddleAudioStore.getState().cameraFacing || 'user';
  const nextFacing=currentFacing==='user'?'environment':'user';
  const currentTrack=controller.cameraStream.getVideoTracks?.()[0];
  if(currentTrack && typeof currentTrack._switchCamera==='function'){
    try{
      currentTrack._switchCamera();
      update({cameraFacing:nextFacing,error:null});
      return;
    }catch(error){
      huddleLogger.debug('NATIVE_SWITCH_CAMERA_FALLBACK',{message:error.message});
    }
  }
  update({cameraBusy:true,error:null});let stream;
  try{
    stream=await captureCameraStream(nextFacing);
    if(!currentSession(session,epoch)){releaseStream(stream);return;}
    await controller.setCamera(stream);
    if(!currentSession(session,epoch)){releaseStream(stream);return;}
    update({cameraFacing:nextFacing});
    const track=stream.getVideoTracks()[0];
    if(track)track.onended=()=>{if(currentSession(session,epoch))toggleHuddleCamera();};
  }catch(error){
    releaseStream(stream);
    if(currentSession(session,epoch))update({error:error.message || 'Unable to switch camera.'});
  }finally{if(currentSession(session,epoch))update({cameraBusy:false});}
}

export async function toggleHuddleScreen() {
  const session=useHuddleStore.getState().session,epoch=audioEpoch;
  if(!session || !controller || useHuddleAudioStore.getState().screenBusy)return;
  update({screenBusy:true,error:null});let stream,source,announced=false;
  const releaseCapture=()=>{
    releaseStream(source);releaseStream(stream);
  };
  try {
    if(controller.screenStream) {
      const shareId=activeScreenShare?.id;
      activeScreenShare=null;
      await controller.setScreen(null);
      stopIOSScreenBroadcast();
      const data=await audioRequest('screen-state',{channelId:session.channelId,sharing:false,...(shareId?{shareId}:{})});
      if(currentSession(session,epoch))useHuddleStore.getState().ingest(session.channelId,data.state);
      return;
    }
    const captureDevices=nativeCaptureDevices();
    if(!captureDevices?.getDisplayMedia)throw new Error('Screen sharing requires HTTPS or a supported desktop build.');
    source=await captureDevices.getDisplayMedia(getScreenCaptureConstraints());
    if(!source?.getVideoTracks?.().length)throw new Error('Could not capture screen video.');
    stream=source;
    if(!currentSession(session,epoch)){releaseCapture();return;}
    prepareScreenTrack(source.getVideoTracks()[0]);
    stream=source;
    if(!currentSession(session,epoch)){releaseCapture();return;}
    const shareMeta=createMobileScreenShareMetadata();
    activeScreenShare=shareMeta;
    const data=await audioRequest('screen-state',{channelId:session.channelId,sharing:true,screenShare:shareMeta});
    announced=true;
    if(!currentSession(session,epoch)){releaseCapture();return;}
    useHuddleStore.getState().ingest(session.channelId,data.state);
    if(controller.mediaMode==='sfu'){const config=await audioRequest('audio-config',{channelId:session.channelId});if(!currentSession(session,epoch)){releaseCapture();return;}await controller.updateConfiguration(config);}
    await controller.setScreen(stream);
    if(!currentSession(session,epoch)){releaseCapture();return;}
    globalThis.electronAPI?.setHuddleScreenSharing?.(true);
    source.getVideoTracks()[0].onended=()=>{if(currentSession(session,epoch) && controller?.screenStream===source)toggleHuddleScreen();};
  } catch(error) {
    releaseCapture();
    if(currentSession(session,epoch))globalThis.electronAPI?.setHuddleScreenSharing?.(false);
    if(currentSession(session,epoch)) {
      if(announced && stream){const shareId=activeScreenShare?.id;activeScreenShare=null;audioRequest('screen-state',{channelId:session.channelId,sharing:false,...(shareId?{shareId}:{})}).then(data=>{if(currentSession(session,epoch))useHuddleStore.getState().ingest(session.channelId,data.state);}).catch(e=>{if(currentSession(session,epoch))update({error:e.message});});}
      update({error:error.name==='NotAllowedError'?'Screen sharing was cancelled or denied. You can try again.':error.message});
    }
  } finally {if(currentSession(session,epoch))update({screenBusy:false});}
}

export async function updateHuddleFeature(action,payload) {
  const session=useHuddleStore.getState().session;if(!session)return;
  try {const data=await audioRequest(action,{channelId:session.channelId,...payload});
    if(useHuddleStore.getState().session?.id===session.id)useHuddleStore.getState().ingest(session.channelId,data.state);
    return data.state;
  } catch(error){update({error:error.message});throw error;}
}

export function bindHuddleAudio(socket) {
  const signal=message=>controller?.receive(message),disconnected=()=>{clearTimeout(renewTimer);controller?.pause();};
  socket.on('huddle:signal',signal);socket.on('disconnect',disconnected);

  const unsubscribe=useHuddleStore.subscribe(state=>{
    const context=controller?.context;
    if(!context)return;
    if(state.session?.id!==context.sessionId){stopHuddleAudio();return;}
    controller?.sync(state.byChannel[context.channelId]);
  });
  return ()=>{socket.off('huddle:signal',signal);socket.off('disconnect',disconnected);unsubscribe();stopHuddleAudio();};
}
