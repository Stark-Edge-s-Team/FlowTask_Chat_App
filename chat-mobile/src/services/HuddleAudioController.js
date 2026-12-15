import {NativeModules} from 'react-native';
import {releaseStream} from '../features/huddle/services/releaseStream';
import {huddleLogger} from '../features/huddle/utils/huddle.logger';
import {HuddleAudioMixer} from '../features/huddle/services/audioMixer.service';
import {configureScreenSender} from '../features/huddle/services/screenQuality.service';
// Native small-group transport. Session IDs own independent peer connections; React never captures media.
export class HuddleAudioController {
  constructor({send,onUpdate,onLocalEnded=()=>{},onScreenStopped=()=>{},PeerConnection=globalThis.RTCPeerConnection,makeStream=tracks=>new MediaStream(tracks),AudioMixer=HuddleAudioMixer}) {
    this.audioMixer=new AudioMixer();
    this.send=send; this.update=onUpdate; this.onLocalEnded=onLocalEnded;
    this.onScreenStopped=onScreenStopped;
    this.PeerConnection=PeerConnection; this.makeStream=makeStream;
    this.peers=new Map(); this.remoteAudio=new Map(); this.remoteCameras=new Map(); this.remoteScreens=new Map(); this.remoteScreenPresenter=null; this.context=null; this.stream=null; this.pending=[]; this.initialized=false; this.muted=false;
  }

  begin({stream,channelId,sessionId}) {
    this.stop();
    this.stream=stream; this.context={channelId,sessionId}; this.muted=false;
    for(const track of stream.getAudioTracks())track.onended=()=>{this.setMuted(true);this.onLocalEnded(channelId);};
    this.update({connection:'preparing',localMicrophoneStream:stream,muted:false,error:null,remoteStream:null,notice:null});
  }

  configure({state,rtcConfiguration,notice,expiresAt}) {
    if(!this.context || !this.stream)return;
    const own=state.participants.find(p=>p.id===this.context.sessionId);
    if(!own?.audioReady || !own.mediaId)throw new Error('Audio session was not registered. Join again.');
    this.context={...this.context,huddleId:String(state.huddle._id),mediaId:own.mediaId};
    this.config=rtcConfiguration; this.expiresAt=expiresAt; this.initialized=true;
    this.update({notice,error:null});this.sync(state);
    const waiting=this.pending.splice(0);
    waiting.forEach(message=>this.receive(message));
  }

  sync(state) {
    if(!this.context || !this.initialized)return;
    const own=state?.participants.find(p=>p.id===this.context.sessionId);
    if(!state?.huddle || !own?.audioReady || own.connection!=='connected') {
      this.closePeer();this.update({connection:'reconnecting'});return;
    }
    const remotes=state.participants.filter(p=>p.id!==own.id && p.audioReady && p.connection==='connected');
    this.remoteScreenPresenter=remotes.find(remote=>remote.screenSharing)?.id || null;
    const desired=new Map(remotes.map(remote=>[remote.id,remote]));
    for(const peer of this.peers.values()) {
      if(desired.get(peer.id)?.mediaId!==peer.mediaId)this.closePeer(peer);
    }
    for(const remote of remotes)if(!this.peers.has(remote.id))this.createPeer(own,remote);
    this.publishConnection();this.publishRemote(this.remoteScreens);
    // Lifecycle snapshots and signaling can arrive on different socket paths.
    // Replay bounded early signals only after authoritative presence creates a peer.
    const waiting=this.pending.splice(0);
    for(const message of waiting)this.receive(message);
  }

  isCurrent(peer) {return !peer.failed && this.peers.get(peer.id)===peer;}

  createPeer(own,remote) {
    const pc=new this.PeerConnection(this.config);
    const peer={id:remote.id,mediaId:remote.mediaId,pc,remoteSources:new Map(),polite:own.id>remote.id,makingOffer:false,ignoreOffer:false,settingAnswer:false,candidates:[],inbound:Promise.resolve(),outbound:Promise.resolve(),audioSync:Promise.resolve(),restarts:0};
    huddleLogger.debug('PEER_CREATED',{participantId:peer.id});
    this.peers.set(peer.id,peer);this.update({connection:'connecting',error:null});
    pc.ontrack=event=>{
      if(!this.isCurrent(peer))return;
      const stream=this.makeStream([event.track]);
      const source=peer.remoteSources.get(event.transceiver?.mid);
      if(event.track.kind==='video' && peer.remoteSources.size && !['camera','screen'].includes(source))return;
      // Old clients use the established reserved SDP slots. New descriptions
      // identify sources by MID, independently of video arrival/slot order.
      const cameraSlot=peer.cameraTransceiver || this.negotiatedVideoSlots(peer)[0];
      const camera=event.track.kind==='video' && (peer.remoteSources.size?source==='camera':event.transceiver===cameraSlot);
      const collection=event.track.kind==='audio'?this.remoteAudio:camera?this.remoteCameras:this.remoteScreens;
      releaseStream(collection.get(peer.id),false);
      collection.set(peer.id,stream);
      this.publishRemote(collection);
      if(event.track.kind==='video'){
        event.track.onunmute=()=>{
          if(this.isCurrent(peer) && collection.get(peer.id)===stream)this.publishRemote(collection);
        };
      }
      event.track.onended=()=>{
        if(!this.isCurrent(peer) || collection.get(peer.id)!==stream)return;
        releaseStream(stream,false);
        collection.delete(peer.id);this.publishRemote(collection);
      };
    };
    pc.onicecandidate=event=>{
      if(event.candidate)this.transmit(peer,{candidate:event.candidate.toJSON?.() || event.candidate});
    };
    pc.onnegotiationneeded=async()=>{
      if(!this.isCurrent(peer))return;
      // One deterministic offerer keeps initial setup and ICE restarts free of
      // duplicate offers. The answerer requests a restart over signaling.
      if(peer.polite)return;
      try {
        peer.makingOffer=true;
        await pc.setLocalDescription();
        if(this.isCurrent(peer))this.transmit(peer,{description:{type:pc.localDescription.type,sdp:pc.localDescription.sdp}});
      } catch(error){this.fail(peer,error);}
      finally {peer.makingOffer=false;}
    };
    pc.onconnectionstatechange=()=>{
      if(!this.isCurrent(peer))return;
      const connection=pc.connectionState;
      huddleLogger.debug('ICE',{participantId:peer.id,state:connection});
      this.publishConnection();
      if(connection==='connected'){peer.restarts=0;this.update({error:null});configureScreenSender(peer.screenSender).catch(error=>huddleLogger.debug('SCREEN_QUALITY_UNAVAILABLE',{message:error.message}));}
      if(connection==='failed') {
        // One ICE restart per failure episode; explicit Retry remains available.
        if(peer.restarts++===0){if(peer.polite)this.transmit(peer,{restart:true});else pc.restartIce();this.publishConnection();}
        else this.fail(peer,new Error('Audio connection failed. Retry audio or check your TURN server.'));
      }
    };
    // Only the deterministic offerer reserves slots. An answerer's locally
    // added transceivers are not associated with the incoming offer by JSEP.
    if(!peer.polite) {
      const audioTrack=this.audioMixer.track || this.stream.getAudioTracks()[0];
      if(audioTrack && !this.muted)peer.audioSender=pc.addTrack(audioTrack,this.stream);
      else peer.audioSender=pc.addTransceiver('audio',{direction:'sendrecv'}).sender;
      if(this.muted && peer.audioSender?.track)this.syncPeerAudioSender(peer).catch(()=>{});
      const cameraTrack=this.cameraStream?.getVideoTracks?.().find(t=>t.readyState!=='ended');
      peer.cameraTransceiver=cameraTrack
        ?pc.addTransceiver(cameraTrack,{direction:'sendrecv',streams:[this.cameraStream]})
        :pc.addTransceiver('video',{direction:'sendrecv'});
      const screenTrack=this.screenStream?.getVideoTracks?.()[0];
      const screenTransceiver=screenTrack
        ?pc.addTransceiver(screenTrack,{direction:'sendrecv',streams:[this.screenStream]})
        :pc.addTransceiver('video',{direction:'sendrecv'});
      peer.screenSender=screenTransceiver.sender;
      if(screenTrack)configureScreenSender(peer.screenSender).catch(error=>huddleLogger.debug('SCREEN_QUALITY_UNAVAILABLE',{message:error.message}));
    }
  }

  negotiatedVideoSlots(peer) {
    return (peer.pc.getTransceivers?.() || []).filter(item=>item.mid!=null && item.receiver.track.kind==='video');
  }

  async setTransceiverSendRecv(peer,slot) {
    if(!slot)return;
    slot.direction='sendrecv';
    const senderId=slot?.sender?.id || slot?.sender?._id;
    const setNative=NativeModules?.WebRTCModule?.transceiverSetDirection;
    if(typeof setNative==='function' && peer?.pc?._pcId && senderId) {
      try {await setNative(peer.pc._pcId,senderId,'sendrecv');}
      catch {/* JS direction setter already updated */}
    }
  }

  async bindAnswerTracks(peer) {
    // Remote-created transceivers already own the offered mids, including the
    // two distinct camera/screen slots. Configure them before creating an answer.
    const slots=(peer.pc.getTransceivers?.() || []).filter(item=>item.mid!=null);
    const named=source=>slots.find(slot=>peer.remoteSources.get(slot.mid)===source);
    const audio=(peer.remoteSources.size?named('microphone'):null) || slots.find(item=>item.receiver.track.kind==='audio');
    const [camera,screen]=peer.remoteSources.size?[named('camera'),named('screen')]:this.negotiatedVideoSlots(peer);
    peer.audioSender=audio?.sender;peer.cameraTransceiver=camera;peer.screenSender=screen?.sender;
    const replacements=[[camera,this.cameraStream?.getVideoTracks()[0]],[screen,this.screenStream?.getVideoTracks()[0]]];
    if(audio)await this.setTransceiverSendRecv(peer,audio);
    await Promise.all([
      audio?this.syncPeerAudioSender(peer):Promise.resolve(),
      ...replacements.filter(([slot])=>slot).map(async([slot,track])=>{
        await this.setTransceiverSendRecv(peer,slot);
        return slot.sender.replaceTrack(track || null);
      }),
    ]);
    configureScreenSender(peer.screenSender).catch(error=>huddleLogger.debug('SCREEN_QUALITY_UNAVAILABLE',{message:error.message}));
  }

  transmit(peer,signal) {
    const context=this.context;
    if(signal.description){
      const mediaSources=(peer.pc.getTransceivers?.() || []).filter(slot=>slot.mid!=null).map(slot=>({mid:slot.mid,source:slot.sender===peer.audioSender?'microphone':slot===peer.cameraTransceiver?'camera':slot.sender===peer.screenSender?'screen':null})).filter(slot=>slot.source);
      if(mediaSources.length)signal={...signal,mediaSources};
    }
    peer.outbound=peer.outbound.then(async()=>{
      if(!this.isCurrent(peer) || !this.initialized || !context)return;
      huddleLogger.debug(signal.description?.type?.toUpperCase() || 'ICE_SENT',{participantId:peer.id});
      await this.send('signal',{channelId:context.channelId,huddleId:context.huddleId,targetSessionId:peer.id,
        fromMediaId:context.mediaId,toMediaId:peer.mediaId,signal});
    }).catch(error=>{
      const transient=['SIGNALING_FAILED','NETWORK_DISCONNECTED'].includes(error?.code);
      if(transient && (!signal.description || peer.pc.connectionState==='connected')){
        huddleLogger.debug('SIGNAL_TRANSIENT_ERROR',{participantId:peer.id,code:error.code,message:error.message});
        return;
      }
      this.fail(peer,error);
    });
  }

  receive(message) {
    const context=this.context;
    if(!context || message.channelId!==context.channelId || message.toSessionId!==context.sessionId)return;
    if(!this.initialized) {
      if(this.pending.length<64)this.pending.push(message);else this.update({error:'Too many early media signals. Retry audio.'});
      return;
    }
    if(message.huddleId!==context.huddleId || message.toMediaId!==context.mediaId)return;
    const peer=this.peers.get(message.fromSessionId);
    if(!peer){if(this.pending.length<64)this.pending.push(message);else this.update({error:'Too many early media signals. Retry audio.'});return;}
    if(message.huddleId!==context.huddleId || message.toMediaId!==context.mediaId || message.fromSessionId!==peer.id || message.fromMediaId!==peer.mediaId)return;
    peer.inbound=peer.inbound.then(async()=>{
      if(!this.isCurrent(peer))return;
      const {description,candidate,restart,mediaSources}=message.signal;
      const pc=peer.pc;
      if(restart) {
        if(!peer.polite){pc.restartIce?.();pc.onnegotiationneeded?.();}
      } else if(description) {
        const readyForOffer=!peer.makingOffer && (pc.signalingState==='stable' || peer.settingAnswer);
        const collision=description.type==='offer' && !readyForOffer;
        peer.ignoreOffer=!peer.polite && collision;
        if(peer.ignoreOffer)return;
        peer.remoteSources=new Map((mediaSources || []).map(({mid,source})=>[mid,source]));
        peer.settingAnswer=description.type==='answer';
        try {await pc.setRemoteDescription(description);}
        finally {peer.settingAnswer=false;}
        if(!this.isCurrent(peer))return;
        const candidates=peer.candidates.splice(0);
        for(const queued of candidates)await this.addCandidate(peer,queued);
        if(description.type==='offer') {
          if(peer.polite)await this.bindAnswerTracks(peer);
          if(!this.isCurrent(peer))return;
          await pc.setLocalDescription();
          if(this.isCurrent(peer))this.transmit(peer,{description:{type:pc.localDescription.type,sdp:pc.localDescription.sdp}});
        }
      } else if(candidate) {
        // A polite peer's answer can reuse the ignored offer's ICE generation.
        // Hold those candidates, then filter them against the accepted SDP.
        if(!pc.remoteDescription || peer.ignoreOffer) {
          if(peer.candidates.length>=64)throw new Error('Too many pending ICE candidates');
          peer.candidates.push(candidate);
        } else await this.addCandidate(peer,candidate);
      }
    }).catch(error=>this.fail(peer,error));
  }

  async addCandidate(peer,candidate) {
    if(!this.isCurrent(peer))return;
    // Candidates from a previous ICE generation must not poison a restart.
    if(candidate.usernameFragment && !peer.pc.remoteDescription.sdp.includes(`a=ice-ufrag:${candidate.usernameFragment}`))return;
    await peer.pc.addIceCandidate(candidate);
  }

  outgoingAudioTrack() {
    if(this.muted)return null;
    const track=this.audioMixer.track || this.stream?.getAudioTracks()[0] || null;
    if(track)track.enabled=true;
    return track;
  }

  syncPeerAudioSender(peer) {
    if(!peer || peer.failed)return Promise.resolve();
    if(peer.audioSyncing){peer.audioSyncPending=true;return peer.audioSync || Promise.resolve();}
    const run=async()=>{
      peer.audioSyncing=true;
      try {
        do {
          peer.audioSyncPending=false;
          if(peer.failed || (this.peers.has(peer.id) && !this.isCurrent(peer)))return;
          const senders=new Set();
          if(peer.audioSender)senders.add(peer.audioSender);
          for(const sender of peer.pc?.getSenders?.() || []){
            if(sender?.track?.kind==='audio')senders.add(sender);
          }
          if(!senders.size)return;
          const targetMuted=this.muted;
          const outgoing=this.outgoingAudioTrack();
          await Promise.all([...senders].map(async sender=>{
            if(targetMuted && sender.track)sender.track.enabled=false;
            await sender.replaceTrack?.(outgoing);
          }));
          if(this.muted!==targetMuted)peer.audioSyncPending=true;
        } while(peer.audioSyncPending && !peer.failed && (!this.peers.has(peer.id) || this.isCurrent(peer)));
      } finally {
        peer.audioSyncing=false;
      }
    };
    peer.audioSync=run();
    return peer.audioSync;
  }

  setMuted(muted) {
    this.muted=Boolean(muted);
    this.stream?.getAudioTracks().forEach(track=>{track.enabled=!this.muted;});
    if(this.audioMixer.track)this.audioMixer.track.enabled=!this.muted;
    // Detach the sender track on mute so WebRTC stops sending RTP/comfort-noise
    // frames on mobile, and reattach it on unmute without renegotiation.
    for(const peer of this.peers.values()) {
      if(peer.failed)continue;
      if(peer.audioSender?.track)peer.audioSender.track.enabled=!this.muted;
      this.syncPeerAudioSender(peer).catch(()=>{});
    }
    this.update({muted:this.muted});
  }

  async setMicrophone(stream) {
    const context=this.context;
    const track=stream.getAudioTracks()[0];
    track.enabled=!this.muted;
    const outgoing=await this.audioMixer.setSources(stream,this.screenStream);
    if(this.context!==context || !context)throw new Error('Media session changed');
    if(outgoing)outgoing.enabled=!this.muted;
    const old=this.stream;this.stream=stream;
    await Promise.all([...this.peers.values()].filter(peer=>!peer.failed).map(peer=>this.syncPeerAudioSender(peer)));
    if(this.context!==context || !context)throw new Error('Media session changed');
    track.enabled=!this.muted;
    this.update({localMicrophoneStream:stream});
    const channelId=this.context?.channelId;track.onended=()=>{this.setMuted(true);this.onLocalEnded(channelId);};
    releaseStream(old);
  }

  async setCamera(stream) {
    const context=this.context;
    const old=this.cameraStream;
    const videoTrack=stream?.getVideoTracks?.()[0] || null;
    if(videoTrack)videoTrack.enabled=true;
    await Promise.all([...this.peers.values()].filter(peer=>!peer.failed).map(async peer=>{
      const transceiver=peer.cameraTransceiver;
      if(!transceiver)return;
      if(videoTrack){
        await this.setTransceiverSendRecv(peer,transceiver);
      }
      await transceiver.sender.replaceTrack(videoTrack);
      if(videoTrack && ['recvonly','inactive'].includes(transceiver.currentDirection)){
        if(peer.polite)this.transmit(peer,{restart:true});
        else peer.pc.onnegotiationneeded?.();
      }
    }));
    if(this.context!==context || !context)throw new Error('Media session changed');
    this.cameraStream=stream || null;
    releaseStream(old);
    this.update({localCameraStream:this.cameraStream});
  }

  async setScreen(stream) {
    const old=this.screenStream;
    const context=this.context;
    try {
      const outgoing=await this.audioMixer.setSources(this.stream,stream);
      if(this.context!==context || !context)throw new Error('Media session changed');
      if(outgoing)outgoing.enabled=!this.muted;
      await Promise.all([...this.peers.values()].filter(peer=>!peer.failed).flatMap(peer=>[
        peer.screenSender?.replaceTrack(stream?.getVideoTracks()[0] || null),peer.audioSender?.replaceTrack(this.muted?null:outgoing)]));
      if(stream)await Promise.all([...this.peers.values()].filter(peer=>!peer.failed).map(peer=>configureScreenSender(peer.screenSender).catch(error=>huddleLogger.debug('SCREEN_QUALITY_UNAVAILABLE',{message:error.message}))));
    } catch(error) {
      if(this.context===context){await this.audioMixer.setSources(this.stream,old).catch(()=>null);await Promise.allSettled([...this.peers.values()].flatMap(peer=>[this.syncPeerAudioSender(peer),peer.screenSender?.replaceTrack(old?.getVideoTracks()[0] || null)]));}
      throw error;
    }
    if(this.context!==context || !context)throw new Error('Media session changed');
    this.screenStream=stream || null;
    releaseStream(old);
    this.update({localScreenStream:this.screenStream});
  }

  pause() {
    this.audioMixer.stop();
    this.cameraStream?.getTracks().forEach(track=>{track.enabled=false;});
    this.update({remoteScreenStream:null,remoteScreenStreams:{}});
    this.initialized=false;this.pending=[];this.closePeer();
    this.stream?.getAudioTracks().forEach(track=>{track.enabled=false;});
    if(this.context)this.update({connection:'reconnecting'});
  }

  restoreTracks() {this.stream?.getAudioTracks().forEach(track=>{track.enabled=!this.muted;});this.cameraStream?.getTracks().forEach(track=>{track.enabled=true;});}

  updateConfiguration({rtcConfiguration,expiresAt,notice}) {
    this.config=rtcConfiguration;this.expiresAt=expiresAt;
    for(const peer of this.peers.values())if(!peer.failed)peer.pc.setConfiguration(rtcConfiguration);
    this.update({notice});
  }

  publishConnection() {
    const peers=[...this.peers.values()];
    const states=peers.map(peer=>peer.failed?'failed':peer.pc.connectionState);
    const connection=!peers.length?'waiting':states.some(state=>state==='connected')?'connected'
      :states.every(state=>state==='failed')?'failed'
      :states.some(state=>['disconnected','failed'].includes(state))?'reconnecting':'connecting';
    this.update({connection,failedPeerIds:peers.filter(peer=>peer.failed).map(peer=>peer.id)});
  }

  publishRemote(collection) {
    if(collection===this.remoteAudio) {
      // Keep the same output stream as peers join/leave so audio playback and
      // the selected speaker are not restarted for every participant event.
      const tracks=[...collection.values()].flatMap(stream=>stream.getAudioTracks());
      if(!this.remoteStream && tracks.length)this.remoteStream=this.makeStream(tracks);
      else if(this.remoteStream) {
        for(const track of this.remoteStream.getTracks())if(!tracks.includes(track))this.remoteStream.removeTrack(track);
        for(const track of tracks)if(!this.remoteStream.getTracks().includes(track))this.remoteStream.addTrack(track);
      }
      this.update({remoteStream:tracks.length?this.remoteStream:null,remoteAudioStreams:Object.fromEntries(collection)});
    } else if(collection===this.remoteCameras)this.update({remoteCameraStreams:Object.fromEntries(collection)});
    else this.update({remoteScreenStream:collection.get(this.remoteScreenPresenter) || null,remoteScreenStreams:Object.fromEntries(collection)});
  }

  fail(peer,error) {
    if(!this.isCurrent(peer))return;
    // A failed remote must not switch off the microphone, camera, or screen
    // sent to other participants. Explicit Retry can rebuild this transport.
    this.closePeer(peer);
    peer.failed=true;this.peers.set(peer.id,peer);
    this.publishConnection();this.update({error:error.message || 'Audio connection failed'});
  }

  closePeer(peer) {
    if(!peer) {
      for(const current of [...this.peers.values()])this.closePeer(current);
      releaseStream(this.remoteStream,false);this.remoteStream=null;
      return;
    }
    this.peers.delete(peer.id);
    const pc=peer.pc;
    pc.ontrack=pc.onicecandidate=pc.onnegotiationneeded=pc.onconnectionstatechange=null;
    peer.candidates=[];pc.close();
    for(const collection of [this.remoteAudio,this.remoteCameras,this.remoteScreens]) {
      const stream=collection.get(peer.id);
      stream?.getTracks?.().forEach(track=>{track.onended=null;});
      releaseStream(stream,false);
      collection.delete(peer.id);this.publishRemote(collection);
    }
  }

  stop() {
    this.audioMixer.stop();
    releaseStream(this.cameraStream);this.cameraStream=null;
    this.update({localCameraStream:null,remoteCameraStreams:{}});
    releaseStream(this.screenStream);this.screenStream=null;
    this.remoteScreenPresenter=null;
    this.initialized=false;this.pending=[];this.closePeer();
    releaseStream(this.stream);
    this.stream=null;this.context=null;
    this.update({connection:'idle',failedPeerIds:[],localMicrophoneStream:null,remoteStream:null,localScreenStream:null,remoteScreenStream:null,remoteScreenStreams:{},muted:false,notice:null});
  }
}
