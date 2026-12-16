import {screenShareViews} from '../../features/huddle/utils/screenShareViews';
import {createPortal} from 'react-dom';
import {huddlePeople} from '../../features/huddle/utils/huddlePeople';
import {useEffect,useRef,useState} from 'react';
import {MonitorUp,Hand,Smile,NotebookPen,X,Eye,Pencil,Maximize2,LayoutGrid,Settings} from 'lucide-react';
import {toggleHuddleScreen,updateHuddleFeature} from '../../services/huddleAudioService';
import {useSharedHuddleNotes} from '../../features/huddle/hooks/useSharedHuddleNotes';
import HuddleScreenStage from './HuddleScreenStage';
import {HuddleNotesLinksBar,HuddleNotesText} from './HuddleNotesText';

export default function HuddleTools({state,session,audio,isHost=false,controlsHost,notesHost,screenFocused=true,onScreenFocus}) {
  const [notesOpen,setNotesOpen]=useState(false),[reactionsOpen,setReactionsOpen]=useState(false),[previewNotes,setPreviewNotes]=useState(false);
  const [settingsOpen,setSettingsOpen]=useState(false);
  const [saving,setSaving]=useState(false),[feedback,setFeedback]=useState('');
  const [policyBusy,setPolicyBusy]=useState(false),[policyError,setPolicyError]=useState('');
  const [expandedShareId,setExpandedShareId]=useState(null);
  const notesPanel=useRef(null),notesButton=useRef(null);
  useEffect(()=>{
    if(!notesOpen)return;
    const dismiss=event=>{
      if(notesPanel.current?.contains(event.target) || notesButton.current?.contains(event.target))return;
      setNotesOpen(false);
    };
    const documents=new Set([notesPanel.current?.ownerDocument,notesButton.current?.ownerDocument].filter(Boolean));
    for(const doc of documents)doc.addEventListener('pointerdown',dismiss,true);
    return()=>{for(const doc of documents)doc.removeEventListener('pointerdown',dismiss,true);};
  },[notesOpen,controlsHost,notesHost]);
  const notes=useSharedHuddleNotes({enabled:notesOpen,state,session});
  const own=state?.participants.find(p=>p.id===session.id);
  const nativePresenter=Boolean(audio.localScreenShare && globalThis.electronAPI?.updateHuddleShare);
  const shares=screenShareViews(state,audio,session.id);
  const primaryShare=shares.find(value=>value.isLocal) || shares[0];
  const allowMultiple=Boolean(state?.huddle?.allowMultipleScreenSharing);
  const maxShares=allowMultiple?2:1;
  const isLocalSharing=Boolean(audio.localScreenStream || audio.localScreenShare);
  const activeOtherSharers=(state?.participants || []).filter(p=>p.screenSharing && p.id!==session.id).length;
  const shareBlocked=!isLocalSharing && activeOtherSharers>=maxShares;
  const shareBlockedMessage=maxShares===1
    ?(isHost
      ?'Another screen is currently being shared. Turn on "Allow Multiple Screen Sharing" in Settings to share at the same time.'
      :'Another screen is currently being shared. Ask the Host to enable multiple screen sharing.')
    :'Maximum of 2 screens are currently being shared.';
  useEffect(()=>{
    if(expandedShareId && !shares.some(item=>item.id===expandedShareId))setExpandedShareId(null);
  },[shares,expandedShareId]);
  useEffect(()=>{
    if(!isHost)setSettingsOpen(false);
  },[isHost]);
  const expandedShare=expandedShareId?shares.find(item=>item.id===expandedShareId):null;
  const perform=(action,payload)=>updateHuddleFeature(action,payload).catch(error=>setFeedback(error.message));
  const handleShareClick=()=>{
    if(shareBlocked){
      if(isHost && maxShares===1)setSettingsOpen(true);
      setFeedback(shareBlockedMessage);
      return;
    }
    setFeedback('');
    toggleHuddleScreen();
  };
  const handlePolicyToggle=async checked=>{
    if(!isHost || policyBusy)return;
    setPolicyBusy(true);setPolicyError('');setFeedback('');
    try{
      await updateHuddleFeature('screen-sharing-policy',{allowMultipleScreenSharing:checked});
    }catch(error){
      setPolicyError(error.message || 'Could not update screen sharing setting.');
    }finally{
      setPolicyBusy(false);
    }
  };
  const openNotes=()=>{setFeedback('');if(notesOpen)setPreviewNotes(false);setNotesOpen(!notesOpen);};
  const save=async()=>{setSaving(true);setFeedback('');try {if(await notes.save())setFeedback('Notes saved');}catch(error){setFeedback(error.message);}finally{setSaving(false);}};
  const controls=(<div className="huddle-tools-bar">
      {!isLocalSharing && <button onClick={handleShareClick} disabled={audio.screenBusy} aria-disabled={shareBlocked} aria-pressed={false} title={shareBlocked?shareBlockedMessage:'Share screen'} className={shareBlocked?'is-blocked':undefined}><MonitorUp size={19}/>{audio.screenBusy?'Opening…':'Share screen'}</button>}
      <button onClick={()=>perform('hand',{raised:!own?.handRaised})} aria-pressed={Boolean(own?.handRaised)}><Hand size={19}/>{own?.handRaised?'Lower hand':'Raise hand'}</button>
      <button onClick={()=>setReactionsOpen(!reactionsOpen)} aria-expanded={reactionsOpen}><Smile size={19}/>React</button>
      <button ref={notesButton} onClick={openNotes} aria-expanded={notesOpen}><NotebookPen size={19}/>Notes</button>
      {isHost && <button type="button" onClick={()=>setSettingsOpen(value=>!value)} aria-expanded={settingsOpen} aria-label="Host screen sharing settings"><Settings size={19}/>Settings</button>}
    </div>);
  return <section className="huddle-tools">
    {nativePresenter && <p className="huddle-presenter-status" role="status">You’re sharing {audio.localScreenShare.sourceLabel}{audio.localScreenShare.state==='paused'?' · Paused':''}. Screen controls are in the floating source toolbar.</p>}
    <div className="huddle-screen-policy-status" role="status" aria-live="polite">
      <span>{allowMultiple?'Multiple screen sharing enabled (up to 2)':'Single screen sharing mode'}</span>
      {!allowMultiple && shares.length>=2 && <span className="huddle-screen-policy-limit"> · New screen shares paused until active shares drop to 1 or 0.</span>}
    </div>
    {isHost && settingsOpen && <div className="huddle-host-setting" data-testid="host-multi-screen-setting">
      <label className="huddle-host-setting-toggle">
        <input type="checkbox" checked={allowMultiple} disabled={policyBusy} onChange={event=>handlePolicyToggle(event.target.checked)}/>
        <span>
          <strong>Allow Multiple Screen Sharing</strong>
          <small>Allow up to two participants to share their screens simultaneously.</small>
        </span>
      </label>
      {policyBusy && <span className="huddle-host-setting-status" role="status">Updating…</span>}
      {policyError && <span className="huddle-host-setting-error" role="alert">{policyError}</span>}
    </div>}
    {shares.length===1 && primaryShare && <>
      <button className="huddle-focus-share" onClick={()=>onScreenFocus?.(!screenFocused)}>{screenFocused?'Show participants':`View ${primaryShare.isLocal?'your':primaryShare.presenterName || 'shared'} screen`}</button>
      <div className="huddle-share-focus-surface" hidden={!screenFocused}>
        <p className="huddle-screen-label">{primaryShare.isLocal?'You are':`${primaryShare.presenterName || 'Participant'} is`} sharing · {primaryShare.sourceLabel}</p>
        {primaryShare.stream?<HuddleScreenStage stream={primaryShare.stream} local={primaryShare.isLocal} controlsHost={controlsHost} share={primaryShare} busy={audio.screenBusy} presenterName={primaryShare.presenterName}/>:<p role="status">Connecting shared screen…</p>}
      </div>
    </>}
    {shares.length>=2 && <>
      <button className="huddle-focus-share" onClick={()=>onScreenFocus?.(!screenFocused)}>{screenFocused?'Show participants':`View ${shares.length} shared screens`}</button>
      <div className="huddle-share-focus-surface" hidden={!screenFocused}>
        {expandedShare ? <>
          <div className="huddle-screen-switcher" role="tablist" aria-label="Shared screens">
            <button type="button" className="huddle-screen-grid-btn" onClick={()=>setExpandedShareId(null)}><LayoutGrid size={14}/>All screens ({shares.length})</button>
            {shares.map(item=><button key={item.id} type="button" role="tab" aria-selected={item.id===expandedShare.id} className={item.id===expandedShare.id?'is-active':undefined} onClick={()=>setExpandedShareId(item.id)}>{item.isLocal?'Your screen':item.presenterName || 'Participant'}</button>)}
          </div>
          <p className="huddle-screen-label">{expandedShare.isLocal?'You are':`${expandedShare.presenterName || 'Participant'} is`} sharing · {expandedShare.sourceLabel}</p>
          {expandedShare.stream?<HuddleScreenStage stream={expandedShare.stream} local={expandedShare.isLocal} controlsHost={controlsHost} share={expandedShare} busy={audio.screenBusy} presenterName={expandedShare.presenterName}/>:<p role="status">Connecting shared screen…</p>}
        </> : <div className="huddle-multi-screen-grid" data-testid="huddle-multi-screen-grid">
          {shares.map(item=><div key={item.id} className={`huddle-multi-screen-card${item.isLocal?' is-local':''}`}>
            <div className="huddle-multi-screen-header">
              <span className="huddle-screen-label">{item.isLocal?'You are':`${item.presenterName || 'Participant'} is`} sharing · {item.sourceLabel}</span>
              <button type="button" className="huddle-screen-expand-btn" onClick={()=>setExpandedShareId(item.id)} aria-label={`Expand ${item.isLocal?'your':item.presenterName || 'shared'} screen`}><Maximize2 size={14}/>Expand</button>
            </div>
            {item.stream?<HuddleScreenStage stream={item.stream} local={item.isLocal} controlsHost={null} share={item} busy={audio.screenBusy} presenterName={item.presenterName}/>:<p role="status">Connecting shared screen…</p>}
          </div>)}
        </div>}
      </div>
    </>}
    {controlsHost?createPortal(controls,controlsHost):controls}
    {reactionsOpen && <div className="huddle-reactions" aria-label="Huddle reactions">{['👍','❤️','😂','🎉','👏','🙌'].map(emoji=><button key={emoji} aria-label={`React ${emoji}`} onClick={()=>{perform('reaction',{emoji});setReactionsOpen(false);}}>{emoji}</button>)}</div>}
    <div className="huddle-participant-signals" aria-live="polite">{huddlePeople(state?.participants,session?.id).map(p=><ParticipantSignal key={p.id} person={p}/>)}</div>
    {notesOpen && (()=>{const panel=<section ref={notesPanel} className="huddle-notes" aria-label="Meeting notes panel"><header className="huddle-notes-heading"><h3>Meeting notes</h3><div className="huddle-notes-heading-actions"><button type="button" className="huddle-notes-mode-btn" onClick={()=>setPreviewNotes(!previewNotes)} aria-pressed={previewNotes} aria-label={previewNotes?'Edit notes':'Preview notes with clickable links'}>{previewNotes?<><Pencil size={13}/>Edit</>:<><Eye size={13}/>Preview</>}</button><button type="button" onClick={()=>{setPreviewNotes(false);setNotesOpen(false);}} aria-label="Close meeting notes"><X size={18}/></button></div></header><p>Edits are shared live. Save notes to publish them in chat.</p><p className="huddle-notes-status" role="status">{notes.error || (!notes.ready?'Connecting shared notes…':[notes.pending?'Syncing notes…':'',notes.typing.length?`${notes.typing.join(', ')} ${notes.typing.length===1?'is':'are'} typing…`:''].filter(Boolean).join(' ') || 'Everyone is up to date')}</p>{previewNotes?<div className="huddle-notes-preview" aria-label="Meeting notes preview"><HuddleNotesText text={notes.value} emptyText="No notes yet."/></div>:<><textarea ref={notes.textarea} aria-label="Meeting notes" value={notes.value} disabled={!notes.ready} maxLength={10000} onChange={event=>notes.edit(event.target.value)} onBlur={notes.stopTyping} rows={7}/><HuddleNotesLinksBar text={notes.value}/></>}<div className="huddle-notes-actions"><button onClick={save} disabled={saving || !notes.ready}>{saving?'Saving…':'Save notes'}</button></div></section>;return notesHost?createPortal(panel,notesHost):panel;})()}
    {feedback && <div className="huddle-tool-feedback" role="status"><span>{feedback}</span><button type="button" onClick={()=>setFeedback('')} aria-label="Dismiss message"><X size={14}/></button></div>}
  </section>;
}

function ParticipantSignal({person}) {
  if(!person.handRaised)return null;
  return <span>{person.name} ✋</span>;
}
