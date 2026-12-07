import { getChatStreamState, replayChatUpdates, subscribeChatSession, subscribeChatUpdates, unsubscribeChatSession } from './transport.js'

// The transport sequence can advance ahead of SQLite. Keep the projection's
// cursor separate from its durable revision, including during routine saves.
export function mountChatStream(sessionId,{read,publish,invalidate,advance}) {
  let baseline, cursor, generation, epoch, unsubscribe
  let supported=false, disposed=false, syncing, needsSync=false, buffered=[]
  const sidebands=new Map(), snapshotNotices=new Map()
  let retryAt=0

  function apply(snapshot) {
    if (!snapshot?.chat || (baseline && snapshot.revision<=baseline.revision)) return
    replace(snapshot)
  }

  function replace(snapshot,notify=true) {
    baseline=snapshot
    cursor=snapshot.streamCursor
    if (notify) publish(snapshot)
  }

  function receive(frame) {
    if (disposed || frame.sessionId!==sessionId) return
    if (syncing || !baseline) buffered.push(frame)
    else if (!accept(frame)) void resync()?.catch(()=>{})
  }

  function accept(frame,notify=true) {
    if (frame.hostEpoch!==epoch) return false
    if (frame.kind==='invalidate') {
      if (frame.scope==='snapshot') {
        // The web bridge can replace a large delta with a snapshot notice
        // that keeps the run's sequence, independent of Rust's sidebands.
        if (frame.seq<=(snapshotNotices.get(frame.runId) || 0)) return true
        snapshotNotices.set(frame.runId,frame.seq)
        return false
      }
      // Backpressure coalesces invalidations independently, so a newer draft
      // or catalog frame can arrive before the latest queue frame.
      if (frame.seq<=(sidebands.get(frame.scope) || 0)) return true
      sidebands.set(frame.scope,frame.seq)
      invalidate(frame)
      return true
    }
    const through=cursor?.hostEpoch===epoch && frame.runId===cursor?.runId ? cursor.throughSeq : 0
    if (through>=frame.seq || frame.durableRevision<baseline.revision) return true
    if (frame.kind==='checkpoint' && frame.durableRevision===baseline.revision) {
      // A baseline can already include a routine checkpoint's text while its
      // cursor still points to the delta that was written to disk.
      if (frame.throughSeq<=through && !frame.ops.length && !('turn' in frame) && !frame.chat) {
        cursor={hostEpoch:epoch,runId:frame.runId,throughSeq:frame.seq}
        return true
      }
    }
    if (frame.seq!==through+1 ||
      (frame.kind==='checkpoint' ? frame.baseRevision!==baseline.revision : frame.durableRevision!==baseline.revision)) return false
    const items=frame.ops.length ? [...baseline.chat.items] : baseline.chat.items
    for (const op of frame.ops) {
      const index=items.findIndex(item=>item.id===(op.itemId ?? op.item?.id))
      if (op.type==='appendText') {
        if (index<0) return false
        items[index]={...items[index],text:(items[index].text || '')+op.text}
      } else if (op.type==='appendOutput') {
        if (index<0) return false
        const item=items[index], previous=item.output || ''
        if (op.keep>previous.length) return false
        items[index]={...item,output:previous.slice(previous.length-op.keep)+op.text,outputTruncated:op.truncated}
      } else if (index>=0 && (!op.beforeId || op.beforeId===op.item.id)) items[index]=op.item
      else {
        if (index>=0) items.splice(index,1)
        const before=op.beforeId ? items.findIndex(item=>item.id===op.beforeId) : -1
        items.splice(before<0 ? items.length : before,0,op.item)
      }
    }
    cursor={hostEpoch:epoch,runId:frame.runId,throughSeq:frame.seq}
    baseline={...baseline,revision:frame.durableRevision,streamCursor:cursor,
      ...(frame.kind==='checkpoint' && 'turn' in frame ? {turn:frame.turn} : {}),
      ...(frame.unreadCompletion ? {unreadCompletion:frame.unreadCompletion} : {}),
      chat:{...baseline.chat,...(frame.kind==='checkpoint' ? frame.chat : {}),items}}
    if (notify) {
      advance(baseline.revision)
      if (frame.ops.length || frame.kind==='checkpoint' && ('turn' in frame || frame.chat)) publish(baseline)
    }
    return true
  }

  function drain(frames,notify=true) {
    const invalidations=frames.filter(frame=>frame.kind==='invalidate')
      .sort((a,b)=>a.seq-b.seq)
    const ordered=frames.filter(frame=>frame.kind!=='invalidate')
      .sort((a,b)=>a.durableRevision-b.durableRevision || a.seq-b.seq)
    for (const frame of [...ordered,...invalidations]) {
      if (frame.hostEpoch===epoch && !accept(frame,notify)) needsSync=true
    }
  }

  function resync() {
    if (disposed || syncing) return syncing
    needsSync=false
    syncing=(async()=>{
      const started=getChatStreamState()
      const snapshot=await read(true)
      if (disposed || !snapshot?.chat) return snapshot
      const current=getChatStreamState()
      if (started.generation!==current.generation || started.hostEpoch && current.hostEpoch!==started.hostEpoch) {
        needsSync=true
        return snapshot
      }
      const usePush=unsubscribe && current.healthy && snapshot.streamAvailable!==false
      if (!baseline || snapshot.revision>=baseline.revision) replace(snapshot,!usePush)
      if (epoch!==current.hostEpoch) {sidebands.clear();snapshotNotices.clear()}
      epoch=current.hostEpoch
      generation=current.generation
      supported=false
      if (!usePush) return snapshot
      try {
        const cursor=baseline.streamCursor
        const localCursor=cursor && (!epoch || cursor.hostEpoch===epoch) ? cursor : null
        const replay=await replayChatUpdates(sessionId,localCursor,baseline.revision)
        if (disposed) return snapshot
        const latest=getChatStreamState()
        if (latest.generation!==generation || latest.hostEpoch!==replay.hostEpoch) {
          needsSync=true
          return snapshot
        }
        if (epoch!==replay.hostEpoch) {sidebands.clear();snapshotNotices.clear()}
        epoch=replay.hostEpoch
        supported=true
        const live=buffered
        buffered=[]
        drain([...replay.frames,...live],false)
      } catch {
        // Older desktop hosts and fixtures can still use the snapshot path.
      } finally {
        if (!disposed) publish(baseline)
      }
      return snapshot
    })().catch(error=>{needsSync=true;throw error}).finally(()=>{
      syncing=null
      retryAt=performance.now()+300
      if (supported && buffered.length) drain(buffered)
      buffered=[]
    })
    return syncing
  }

  function healthy() {
    const current=getChatStreamState()
    return supported && current.healthy && current.generation===generation && current.hostEpoch===epoch &&
      baseline?.streamAvailable!==false && !needsSync
  }

  return {
    apply,
    async start(){
      try {
        unsubscribe=await subscribeChatUpdates(receive)
        if (disposed) {unsubscribe();return}
        await subscribeChatSession(sessionId)
      } catch {
        // Keep snapshot delivery available when subscription setup fails.
      }
      return resync()
    },
    tick(){
      if (disposed || syncing || healthy() || performance.now()<retryAt) return
      const current=getChatStreamState()
      if (needsSync || current.healthy && (generation!==current.generation || epoch!==current.hostEpoch)) {
        return resync()?.catch(()=>{})
      }
      return read(false).then(snapshot=>{
        if (snapshot?.chat && current.healthy && snapshot.streamAvailable!==false &&
          (supported || baseline?.streamAvailable===false)) return resync()?.catch(()=>{})
        apply(snapshot)
      })
    },
    dispose(){
      disposed=true
      unsubscribe?.()
      unsubscribeChatSession(sessionId)
      buffered=[]
    },
  }
}
