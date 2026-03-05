// game.js (ChaosSchach v1.1)
// Devices: no keyboard modifiers required.
// Input rules:
// - Select with click/tap.
// - Execute by DOUBLE-CLICK / DOUBLE-TAP on target square.
// - Loaded rook THROW by drag: hold rook and drag exactly 2 squares orthogonally, release.
// - Queen optional swap after queen capture: DOUBLE-CLICK an own piece to swap with queen; otherwise commit.
//
// Audio: intentionally stubbed (no sound assets required).

/* =========================================================
   Utilities
========================================================= */
const FILES = "abcdefgh";
const RANKS = "12345678";
function clamp(n,a,b){ return Math.max(a, Math.min(b,n)); }
function posToIdx(pos){ return pos.y*8+pos.x; }
function inBounds(x,y){ return x>=0 && x<8 && y>=0 && y<8; }
function algebraic(pos){ return `${FILES[pos.x]}${RANKS[7-pos.y]}`; }
function deepClone(obj){ return structuredClone(obj); }
function randId(prefix){ return `${prefix}_${Math.random().toString(16).slice(2,10)}`; }

/* =========================================================
   Services
========================================================= */
class AssetRegistry{
  constructor(){
    this.piecesBase = "assets/pieces"; // optional
    this.status = {
      frozen: { type:"css", className:"status-frozen" },
      armed:  { type:"css", className:"status-armed"  },
    };
  }
  piecePath(pieceType, color){
    const map = { K:"king", Q:"queen", R:"rook", N:"knight", P:"pawn", M:"mage" };
    const p = map[pieceType] ?? null;
    if (!p) return null;
    const c = (color==="w") ? "white" : "black";
    return `${this.piecesBase}/${p}_${c}.png`;
  }
}

class AudioBus{
  play(){ /* no-op */ }
  playPath(){ /* no-op */ }
}

class AnimBus{
  constructor(){ this.listeners = new Map(); }
  on(evt, fn){
    if (!this.listeners.has(evt)) this.listeners.set(evt, new Set());
    this.listeners.get(evt).add(fn);
  }
  emit(evt, payload){
    this.listeners.get(evt)?.forEach(fn => { try{ fn(payload); }catch(e){ console.error(e); } });
  }
}

class VoiceBus{
  play(){ /* no-op (kept for future) */ }
}

/* =========================================================
   Model: Engine (no DOM, no audio, no timers)
========================================================= */
const PHASE = Object.freeze({
  IDLE:"IDLE", SELECTED:"SELECTED", PENDING:"PENDING", SUBACTION:"SUBACTION",
  RESOLUTION:"RESOLUTION", COMMITTED:"COMMITTED",
});
const MOVE_KIND = Object.freeze({ MOVE:"MOVE", CAPTURE:"CAPTURE", FREEZE:"FREEZE", THROW:"THROW" });
const PIECE = Object.freeze({ K:"K", Q:"Q", R:"R", N:"N", M:"M", P:"P" });

function otherSide(c){ return c==="w" ? "b" : "w"; }
function sideName(c){ return c==="w" ? "Weiß" : "Schwarz"; }

function makePiece({id,color,type,x,y}){
  return {
    id,color,type,
    pos:{x,y},
    alive:true,
    statuses:{ frozen:0, armed:false },
    bomb:{ timer:null },
    rook:{ loaded:false, loadedPawn:null },
    king:{ hasKill:false, canWrap:false },
    meta:{ spawnedFrom:null },
  };
}

class ChaosSchachEngine{
  constructor(){
    this.state = this._initialState();
    this.undoStack = [];
  }

  _initialState(){
    const pieces=[];
    const add=(p)=>pieces.push(makePiece(p));
    // black
    add({id:"bR_01",color:"b",type:"R",x:0,y:0});
    add({id:"bN_01",color:"b",type:"N",x:1,y:0});
    add({id:"bM_01",color:"b",type:"M",x:2,y:0});
    add({id:"bQ_01",color:"b",type:"Q",x:3,y:0});
    add({id:"bK_01",color:"b",type:"K",x:4,y:0});
    add({id:"bM_02",color:"b",type:"M",x:5,y:0});
    add({id:"bN_02",color:"b",type:"N",x:6,y:0});
    add({id:"bR_02",color:"b",type:"R",x:7,y:0});
    for(let i=0;i<8;i++) add({id:`bP_0${i+1}`,color:"b",type:"P",x:i,y:1});
    // white
    add({id:"wR_01",color:"w",type:"R",x:0,y:7});
    add({id:"wN_01",color:"w",type:"N",x:1,y:7});
    add({id:"wM_01",color:"w",type:"M",x:2,y:7});
    add({id:"wQ_01",color:"w",type:"Q",x:3,y:7});
    add({id:"wK_01",color:"w",type:"K",x:4,y:7});
    add({id:"wM_02",color:"w",type:"M",x:5,y:7});
    add({id:"wN_02",color:"w",type:"N",x:6,y:7});
    add({id:"wR_02",color:"w",type:"R",x:7,y:7});
    for(let i=0;i<8;i++) add({id:`wP_0${i+1}`,color:"w",type:"P",x:i,y:6});

    return {
      phase:PHASE.IDLE,
      turn:{ side:"w", index:0 },
      selection:{ selectedId:null, legal:[], multiJump:{active:false,pieceId:null}, lastMovedPieceId:null },
      pending:{
        needsPromotion:null,
        queenSwap:{ available:false, queenId:null } // optional, expires on commit
      },
      rules:{ enPassant:null },
      pieces,
      graveyard:[],
      game:{ ended:false, winner:null, reason:null },
      debug:{ lastEvent:null },
    };
  }

  getState(){ return this.state; }
  dumpState(){ return deepClone(this.state); }

  _setPhase(phase, reason=null){
    this.state.phase = phase;
    this.state.debug.lastEvent = { phase, reason, t: Date.now() };
  }
  _pushUndo(){ this.undoStack.push(deepClone(this.state)); }
  canUndo(){ return this.undoStack.length>0 && this.state.phase!==PHASE.COMMITTED; }
  undo(){
    if(!this.canUndo()) return {ok:false,error:"UNDO_NOT_AVAILABLE"};
    this.state = this.undoStack.pop();
    this._clearSelection();
    this._setPhase(PHASE.IDLE,"undo");
    return {ok:true};
  }
  reset(){ this.undoStack=[]; this.state=this._initialState(); return {ok:true}; }

  _clearSelection(){
    this.state.selection.selectedId=null;
    this.state.selection.legal=[];
    this.state.selection.multiJump={active:false,pieceId:null};
  }

  _pieceById(id){ return this.state.pieces.find(p=>p.id===id) || null; }
  _alivePieces(){ return this.state.pieces.filter(p=>p.alive); }
  _pieceAt(x,y){
    for(const p of this.state.pieces){
      if(p.alive && p.pos.x===x && p.pos.y===y) return p;
    }
    return null;
  }
  _isFrozen(p){ return (p.statuses?.frozen ?? 0) > 0; }

  /* =====================================================
     Public selection / action entry points
  ====================================================== */
  selectSquare(x,y){
    const S=this.state;
    if(S.game.ended) return {ok:false,error:"GAME_ENDED"};

    const side=S.turn.side;
    const p=this._pieceAt(x,y);

    // click empty: only sets/clears selection; execution is via doubleclick handler.
    if(!p){
      if(S.selection.selectedId){
        // keep selection for doubleclick; allow clearing by clicking empty twice (optional)
        this._setPhase(PHASE.SELECTED,"emptyClickKeep");
        return {ok:true,event:{type:"noop"}};
      }
      this._clearSelection();
      this._setPhase(PHASE.IDLE,"emptyClick");
      return {ok:true,event:{type:"selectionCleared"}};
    }

    if(p.color===side){
      if(this._isFrozen(p)){
        this._selectPiece(p.id,[]);
        this._setPhase(PHASE.SELECTED,"selectFrozen");
        return {ok:true,event:{type:"selectedFrozen",pieceId:p.id}};
      }
      const legal=this._generateLegalForPiece(p);
      this._selectPiece(p.id,legal);
      this._setPhase(PHASE.SELECTED,"selectOwn");
      return {ok:true,event:{type:"selected",pieceId:p.id,legal}};
    }

    // enemy clicked: just info; capture needs selection + doubleclick on enemy square
    return {ok:true,event:{type:"noopEnemy"}};
  }

  executeOnSquare(x,y){
    // used by controller on doubleclick/doubletap
    const S=this.state;
    if(S.game.ended) return {ok:false,error:"GAME_ENDED"};

    // Queen swap optional: if swap available and user doubleclicks own piece -> swap
    if(S.pending.queenSwap.available){
      const target=this._pieceAt(x,y);
      const q=this._pieceById(S.pending.queenSwap.queenId);
      if(target && target.alive && q && q.alive){
        if(target.color===S.turn.side && q.color===S.turn.side && target.id!==q.id){
          this._pushUndo();
          const a={...q.pos}, b={...target.pos};
          q.pos=b; target.pos=a;
          S.pending.queenSwap={available:false,queenId:null};
          this._clearSelection();
          this._setPhase(PHASE.PENDING,"queenSwapUsed");
          const events=[{type:"swap", queenId:q.id, otherId:target.id, a,b}];

          const promoPawn = (target.type==="P") ? target : ((q.type==="P") ? q : null);
          const promo = promoPawn ? this._promotionIfAny(promoPawn) : null;
          if(promo){
            S.pending.needsPromotion=promo;
            events.push({type:"promotionRequired", ...promo, reason:"swap"});
          }
          return {ok:true,event:{type:"subaction",events}};
        }
      }
    }

    // Otherwise: attempt apply legal move/capture/freeze/throw to this square
    if(!S.selection.selectedId) return {ok:false,error:"NO_SELECTED"};
    const legal=S.selection.legal.find(m=>m.to.x===x && m.to.y===y);
    if(!legal) return {ok:false,error:"NOT_LEGAL"};
    return this._applyLegal(legal);
  }

  commitTurn(){
    const S=this.state;
    if(S.game.ended) return {ok:false,error:"GAME_ENDED"};
    if(S.pending.needsPromotion) return {ok:false,error:"PROMOTION_PENDING"};

    const didSomething = (this.undoStack.length>0) || (S.selection.lastMovedPieceId!==null);
    if(!didSomething) return {ok:false,error:"NO_ACTION"};

    this._setPhase(PHASE.COMMITTED,"commit");
    const resolution=this._resolveAfterCommit();
    return {ok:true,event:{type:"turnCommitted",resolution}};
  }

  cancelTurn(){
    if(this.state.game.ended) return {ok:false,error:"GAME_ENDED"};
    if(this.undoStack.length>0){
      this.state = this.undoStack[0];
      this.undoStack=[];
      this._clearSelection();
      this._setPhase(PHASE.IDLE,"cancel");
      return {ok:true,event:{type:"turnCancelledReverted"}};
    }
    this._clearSelection();
    this._setPhase(PHASE.IDLE,"cancelNoSnapshot");
    return {ok:true,event:{type:"turnCancelled"}};
  }

  choosePromotion(pieceId, promoteTo){
    const S=this.state;
    const req=S.pending.needsPromotion;
    if(!req || req.pieceId!==pieceId) return {ok:false,error:"NO_PROMO_REQ"};
    if(!req.allowed.includes(promoteTo)) return {ok:false,error:"PROMO_NOT_ALLOWED"};

    this._pushUndo();
    const p=this._pieceById(pieceId);
    if(!p || !p.alive) return {ok:false,error:"INVALID_PIECE"};
    p.type=promoteTo;
    S.pending.needsPromotion=null;
    this._setPhase(PHASE.PENDING,"promotionChosen");
    return {ok:true,event:{type:"promoted",pieceId,promoteTo}};
  }

  /* =====================================================
     Core apply
  ====================================================== */
  _selectPiece(id, legal){
    this.state.selection.selectedId=id;
    this.state.selection.legal=legal;
  }

  _applyLegal(legal){
    const S=this.state;
    const piece=this._pieceById(S.selection.selectedId);
    if(!piece || !piece.alive) return {ok:false,error:"NO_SELECTED_PIECE"};
    if(piece.color!==S.turn.side) return {ok:false,error:"NOT_YOUR_TURN"};
    if(this._isFrozen(piece)) return {ok:false,error:"FROZEN"};

    this._pushUndo();

    const from={...piece.pos};
    const to={...legal.to};
    const kind=legal.kind;
    const events=[];

    // Freeze (Mage) - does not move
    if(kind===MOVE_KIND.FREEZE){
      const target=this._pieceAt(to.x,to.y);
      if(!target || !target.alive) return {ok:false,error:"NO_TARGET"};
      target.statuses.frozen = Math.max(target.statuses.frozen, 1);
      events.push({type:"freeze", by:piece.id, target:target.id, at:{...target.pos}});
      this._clearSelection();
      this._setPhase(PHASE.PENDING,"freezeDone");
      S.selection.lastMovedPieceId=piece.id;
      return {ok:true,event:{type:"action",events}};
    }

    // Throw (Loaded rook)
    if(kind===MOVE_KIND.THROW){
      const rook=piece;
      const impact=this._pieceAt(to.x,to.y);

      const loadedPawn=rook.rook.loadedPawn;
      rook.rook.loaded=false;
      rook.rook.loadedPawn=null;

      if(impact && impact.alive){
        const removed=this._explodeAt(to.x,to.y);
        events.push({type:"throwImpactExplode", by:rook.id, at:{x:to.x,y:to.y}, removedIds:removed});
      }else{
        const pawnId=randId(`${loadedPawn?.color ?? rook.color}P`);
        const pawnColor=loadedPawn?.color ?? rook.color;
        const pawn=makePiece({id:pawnId,color:pawnColor,type:"P",x:to.x,y:to.y});
        pawn.meta.spawnedFrom=rook.id;
        this.state.pieces.push(pawn);
        events.push({type:"throwLand", by:rook.id, pawnId, at:{x:to.x,y:to.y}, pawnColor});

        const promo=this._promotionIfAny(pawn);
        if(promo){
          S.pending.needsPromotion=promo;
          events.push({type:"promotionRequired", ...promo});
        }
      }

      this._clearSelection();
      this._setPhase(PHASE.PENDING,"throwDone");
      S.selection.lastMovedPieceId=rook.id;
      return {ok:true,event:{type:"action",events}};
    }

    // Capture handling (incl en passant)
    let captured=null;
    let captureSquare=null;

    if(kind===MOVE_KIND.CAPTURE){
      captured=this._pieceAt(to.x,to.y);
      captureSquare={x:to.x,y:to.y};

      // en passant
      if(piece.type===PIECE.P && !captured && S.rules.enPassant){
        const ep=S.rules.enPassant;
        if(ep.bySide===piece.color && ep.target.x===to.x && ep.target.y===to.y){
          captured=this._pieceById(ep.victimId);
          captureSquare=captured ? {...captured.pos} : null;
        }
      }
      if(!captured || !captured.alive) return {ok:false,error:"NO_CAPTURE_TARGET"};
    }

    // move first (normal move / normal capture)
    piece.pos={x:to.x,y:to.y};
    events.push({type:"pieceMove", pieceId:piece.id, from, to, kind});

    // resolve capture
    if(kind===MOVE_KIND.CAPTURE && captured){
      const capId=captured.id;

      // king shadow step (auto approximation)
      if(captured.type===PIECE.K){
        const start=(captured.color==="w") ? {x:4,y:7} : {x:4,y:0};
        if(!this._pieceAt(start.x,start.y)){
          captured.pos={...start};
          events.push({type:"kingShadowStep", kingId:capId, to:{...start}});
        }else{
          captured.alive=false;
          this.state.graveyard.push(capId);
          events.push({type:"capture", by:piece.id, target:capId, at:{...captureSquare}, removed:true});
        }
      }else{
        captured.alive=false;
        this.state.graveyard.push(capId);
        events.push({type:"capture", by:piece.id, target:capId, at:{...captureSquare}, removed:true});
      }

      // killer king wrap after first kill
      if(piece.type===PIECE.K){
        piece.king.hasKill=true;
        piece.king.canWrap=true;
      }

      // rook loads when it captures any pawn (own or enemy), and TURN ENDS
      if(piece.type===PIECE.R && captured.type===PIECE.P){
        piece.rook.loaded=true;
        piece.rook.loadedPawn={ color:captured.color, type:"P" };
        events.push({type:"rookLoadedPawn", rookId:piece.id, pawnColor:captured.color});
        this._clearSelection();
        this._setPhase(PHASE.PENDING,"rookLoadedEndsTurn");
        S.selection.lastMovedPieceId=piece.id;
        return {ok:true,event:{type:"action",events}};
      }

      // queen capture => swap optional available
      if(piece.type===PIECE.Q){
        S.pending.queenSwap={ available:true, queenId:piece.id };
        events.push({type:"queenSwapAvailable", queenId:piece.id});
        this._clearSelection();
        this._setPhase(PHASE.PENDING,"queenCaptureSwapOptional");
        S.selection.lastMovedPieceId=piece.id;
        return {ok:true,event:{type:"action",events}};
      }

      // knight capture ends
      if(piece.type===PIECE.N){
        this._clearSelection();
        this._setPhase(PHASE.PENDING,"knightCaptureEnds");
        events.push({type:"knightCaptureEnds", knightId:piece.id});
        S.selection.lastMovedPieceId=piece.id;
        return {ok:true,event:{type:"action",events}};
      }
    }

    // pawn double-step en passant
    if(piece.type===PIECE.P){
      const dy=to.y-from.y;
      if(Math.abs(dy)===2){
        const mid={x:to.x, y:(to.y+from.y)/2};
        S.rules.enPassant={ target:mid, victimId:piece.id, bySide:otherSide(piece.color), expiresTurnIndex:S.turn.index+1 };
        events.push({type:"enPassantSet", pawnId:piece.id, target:mid});
      }
    }

    // knight multi-jump without capture
    if(piece.type===PIECE.N && kind===MOVE_KIND.MOVE){
      S.selection.multiJump={active:true, pieceId:piece.id};
      const legalNext=this._generateLegalForPiece(piece);
      this._selectPiece(piece.id, legalNext);
      this._setPhase(PHASE.SELECTED,"knightMultiJump");
      S.selection.lastMovedPieceId=piece.id;
      return {ok:true,event:{type:"action",events,multiJump:true}};
    }

    // promotion
    const promo=this._promotionIfAny(piece);
    if(promo){
      S.pending.needsPromotion=promo;
      events.push({type:"promotionRequired", ...promo});
    }

    S.selection.lastMovedPieceId=piece.id;
    this._clearSelection();
    this._setPhase(PHASE.PENDING,"moveDone");
    return {ok:true,event:{type:"action",events}};
  }

  _promotionIfAny(piece){
    if(!piece.alive) return null;
    if(piece.type!==PIECE.P) return null;
    const lastRank=(piece.color==="w") ? 0 : 7;
    if(piece.pos.y!==lastRank) return null;
    return { pieceId:piece.id, at:{...piece.pos}, allowed:[PIECE.Q,PIECE.R,PIECE.N,PIECE.M,PIECE.K] };
  }

  /* =====================================================
     Legal generation
  ====================================================== */
  _generateLegalForPiece(piece){
    const S=this.state;
    if(piece.color!==S.turn.side) return [];
    if(!piece.alive) return [];
    if(this._isFrozen(piece)) return [];

    const legal=[];

    // loaded rook: throw optional + normal moves
    if(piece.type===PIECE.R && piece.rook.loaded){
      const dirs=[{dx:1,dy:0},{dx:-1,dy:0},{dx:0,dy:1},{dx:0,dy:-1}];
      for(const d of dirs){
        const tx=piece.pos.x+2*d.dx;
        const ty=piece.pos.y+2*d.dy;
        if(!inBounds(tx,ty)) continue;
        legal.push({to:{x:tx,y:ty}, kind:MOVE_KIND.THROW, meta:{rookThrow:true}});
      }
    }

    switch(piece.type){
      case PIECE.P: return legal.concat(this._legalPawn(piece));
      case PIECE.R: return legal.concat(this._legalRook(piece));
      case PIECE.N: return legal.concat(this._legalKnight(piece));
      case PIECE.M: return legal.concat(this._legalMage(piece));
      case PIECE.Q: return legal.concat(this._legalQueen(piece));
      case PIECE.K: return legal.concat(this._legalKing(piece));
      default: return legal;
    }
  }

  _legalPawn(p){
    const S=this.state;
    const dir=(p.color==="w") ? -1 : 1;
    const startRank=(p.color==="w") ? 6 : 1;
    const out=[];
    const {x,y}=p.pos;

    const f1={x, y:y+dir};
    if(inBounds(f1.x,f1.y) && !this._pieceAt(f1.x,f1.y)){
      out.push({to:f1, kind:MOVE_KIND.MOVE});
      const f2={x, y:y+2*dir};
      if(y===startRank && inBounds(f2.x,f2.y) && !this._pieceAt(f2.x,f2.y)){
        out.push({to:f2, kind:MOVE_KIND.MOVE, meta:{pawnDouble:true}});
      }
    }

    for(const dx of [-1,1]){
      const tx=x+dx, ty=y+dir;
      if(!inBounds(tx,ty)) continue;
      const occ=this._pieceAt(tx,ty);
      if(occ && occ.alive && occ.color!==p.color) out.push({to:{x:tx,y:ty}, kind:MOVE_KIND.CAPTURE});
    }

    const ep=S.rules.enPassant;
    if(ep && ep.bySide===p.color && ep.expiresTurnIndex===S.turn.index){
      const tx=ep.target.x, ty=ep.target.y;
      if(Math.abs(tx-x)===1 && ty===y+dir) out.push({to:{x:tx,y:ty}, kind:MOVE_KIND.CAPTURE, meta:{enPassant:true}});
    }

    return out;
  }

  _legalRook(r){
    const out=[];
    const {x,y}=r.pos;
    const dirs=[{dx:1,dy:0},{dx:-1,dy:0},{dx:0,dy:1},{dx:0,dy:-1}];
    for(const d of dirs){
      for(let k=1;k<8;k++){
        const tx=x+d.dx*k, ty=y+d.dy*k;
        if(!inBounds(tx,ty)) break;
        const occ=this._pieceAt(tx,ty);
        if(!occ){
          out.push({to:{x:tx,y:ty}, kind:MOVE_KIND.MOVE});
          continue;
        }
        if(occ.alive){
          // rook captures pawns even if same color
          if(occ.type===PIECE.P) out.push({to:{x:tx,y:ty}, kind:MOVE_KIND.CAPTURE, meta:{rookPawnCapture:true}});
          else if(occ.color!==r.color) out.push({to:{x:tx,y:ty}, kind:MOVE_KIND.CAPTURE});
        }
        break;
      }
    }
    return out;
  }

  _legalKnight(n){
    const out=[];
    const {x,y}=n.pos;
    const jumps=[
      {dx:1,dy:2},{dx:2,dy:1},{dx:2,dy:-1},{dx:1,dy:-2},
      {dx:-1,dy:-2},{dx:-2,dy:-1},{dx:-2,dy:1},{dx:-1,dy:2},
    ];
    for(const j of jumps){
      const tx=x+j.dx, ty=y+j.dy;
      if(!inBounds(tx,ty)) continue;
      const occ=this._pieceAt(tx,ty);
      if(!occ) out.push({to:{x:tx,y:ty}, kind:MOVE_KIND.MOVE, meta:{multiJump:true}});
      else if(occ.color!==n.color) out.push({to:{x:tx,y:ty}, kind:MOVE_KIND.CAPTURE, meta:{endsTurn:true}});
    }
    return out;
  }

  _legalMage(m){
    const out=[];
    const {x,y}=m.pos;

    // 1 step any direction
    for(let dx=-1;dx<=1;dx++){
      for(let dy=-1;dy<=1;dy++){
        if(dx===0 && dy===0) continue;
        const tx=x+dx, ty=y+dy;
        if(!inBounds(tx,ty)) continue;
        const occ=this._pieceAt(tx,ty);
        if(!occ) out.push({to:{x:tx,y:ty}, kind:MOVE_KIND.MOVE});
        else if(occ.color!==m.color) out.push({to:{x:tx,y:ty}, kind:MOVE_KIND.CAPTURE});
      }
    }

    // Freeze LOS orthogonal + diagonal
    const dirs=[
      {dx:1,dy:0},{dx:-1,dy:0},{dx:0,dy:1},{dx:0,dy:-1},
      {dx:1,dy:1},{dx:1,dy:-1},{dx:-1,dy:1},{dx:-1,dy:-1},
    ];
    for(const d of dirs){
      for(let k=1;k<8;k++){
        const tx=x+d.dx*k, ty=y+d.dy*k;
        if(!inBounds(tx,ty)) break;
        const occ=this._pieceAt(tx,ty);
        if(!occ) continue;
        out.push({to:{x:tx,y:ty}, kind:MOVE_KIND.FREEZE, meta:{freeze:true, targetId:occ.id}});
        break;
      }
    }

    return out;
  }

  _legalQueen(q){
    const out=[];
    const {x,y}=q.pos;
    const dirs=[
      {dx:1,dy:0},{dx:-1,dy:0},{dx:0,dy:1},{dx:0,dy:-1},
      {dx:1,dy:1},{dx:1,dy:-1},{dx:-1,dy:1},{dx:-1,dy:-1},
    ];
    for(const d of dirs){
      for(let k=1;k<8;k++){
        const tx=x+d.dx*k, ty=y+d.dy*k;
        if(!inBounds(tx,ty)) break;
        const occ=this._pieceAt(tx,ty);
        if(!occ){ out.push({to:{x:tx,y:ty}, kind:MOVE_KIND.MOVE}); continue; }
        if(occ.color!==q.color) out.push({to:{x:tx,y:ty}, kind:MOVE_KIND.CAPTURE});
        break;
      }
    }
    return out;
  }

  _legalKing(k){
    const out=[];
    const {x,y}=k.pos;
    // 1-step
    for(let dx=-1;dx<=1;dx++){
      for(let dy=-1;dy<=1;dy++){
        if(dx===0 && dy===0) continue;
        const tx=x+dx, ty=y+dy;
        if(!inBounds(tx,ty)) continue;
        const occ=this._pieceAt(tx,ty);
        if(!occ) out.push({to:{x:tx,y:ty}, kind:MOVE_KIND.MOVE});
        else if(occ.color!==k.color) out.push({to:{x:tx,y:ty}, kind:MOVE_KIND.CAPTURE});
      }
    }
    // jump chain (approx): landing squares behind one piece
    const dirs=[
      {dx:1,dy:0},{dx:-1,dy:0},{dx:0,dy:1},{dx:0,dy:-1},
      {dx:1,dy:1},{dx:1,dy:-1},{dx:-1,dy:1},{dx:-1,dy:-1},
    ];
    for(const d of dirs){
      let cx=x, cy=y;
      for(let chain=0;chain<6;chain++){
        const nx=cx+d.dx, ny=cy+d.dy;
        const lx=cx+2*d.dx, ly=cy+2*d.dy;
        if(!inBounds(nx,ny) || !inBounds(lx,ly)) break;
        const mid=this._pieceAt(nx,ny);
        const land=this._pieceAt(lx,ly);
        if(mid && !land){
          out.push({to:{x:lx,y:ly}, kind:MOVE_KIND.MOVE, meta:{kingJump:true}});
          cx=lx; cy=ly; continue;
        }
        break;
      }
    }
    // wrap after first kill
    if(k.king.canWrap){
      for(let dx=-1;dx<=1;dx++){
        for(let dy=-1;dy<=1;dy++){
          if(dx===0 && dy===0) continue;
          let tx=x+dx, ty=y+dy;
          if(tx<0) tx=7; else if(tx>7) tx=0;
          if(ty<0) ty=7; else if(ty>7) ty=0;
          const occ=this._pieceAt(tx,ty);
          if(!occ) out.push({to:{x:tx,y:ty}, kind:MOVE_KIND.MOVE, meta:{wrap:true}});
          else if(occ.color!==k.color) out.push({to:{x:tx,y:ty}, kind:MOVE_KIND.CAPTURE, meta:{wrap:true}});
        }
      }
    }
    return out;
  }

  /* =====================================================
     Explosion + resolution (commit order)
  ====================================================== */
  _explodeAt(cx,cy){
    const removed=[];
    for(let dx=-1;dx<=1;dx++){
      for(let dy=-1;dy<=1;dy++){
        const x=cx+dx, y=cy+dy;
        if(!inBounds(x,y)) continue;
        const p=this._pieceAt(x,y);
        if(p && p.alive){
          p.alive=false;
          removed.push(p.id);
          this.state.graveyard.push(p.id);
        }
      }
    }
    return removed;
  }

  _resolveAfterCommit(){
    const S=this.state;
    this._setPhase(PHASE.RESOLUTION,"resolutionStart");
    const events=[];
    // 1) turnStart
    events.push({type:"turnStart", side:S.turn.side, index:S.turn.index});
    // 2) due explosions (armed pawns)
    const side=S.turn.side;
    for(const p of this._alivePieces().filter(p=>p.type===PIECE.P && p.color===side && p.statuses.armed)){
      if(this._isFrozen(p)) continue;
      if(typeof p.bomb.timer!=="number") p.bomb.timer=1;
      p.bomb.timer -= 1;
      if(p.bomb.timer<=0){
        const at={...p.pos};
        const removed=this._explodeAt(at.x,at.y);
        events.push({type:"explode", sourcePawnId:p.id, at, removedIds:removed});
      }
    }
    // 3) freeze timer update
    for(const p of this._alivePieces().filter(p=>p.color===side)){
      if((p.statuses.frozen ?? 0) > 0){
        p.statuses.frozen -= 1;
        if(p.statuses.frozen===0) events.push({type:"unfreeze", pieceId:p.id, at:{...p.pos}});
      }
    }
    // 4) checkGameEnd
    const aliveW=this._alivePieces().some(p=>p.color==="w");
    const aliveB=this._alivePieces().some(p=>p.color==="b");
    if(!aliveW || !aliveB){
      S.game.ended=true;
      S.game.winner = aliveW ? "w" : "b";
      S.game.reason="ELIMINATION";
      events.push({type:"gameEnd", winner:S.game.winner, reason:S.game.reason});
    }
    // 5) turn switch
    if(!S.game.ended){
      S.turn.side=otherSide(S.turn.side);
      S.turn.index += 1;
    }
    // cleanup
    S.selection.lastMovedPieceId=null;
    S.pending.needsPromotion=null;
    S.pending.queenSwap={available:false, queenId:null}; // swap opportunity expires on commit
    this.undoStack=[];
    this._clearSelection();
    this._setPhase(PHASE.IDLE,"resolutionEnd");
    return {events};
  }
}

/* =========================================================
   View: Renderer (DOM-only)
========================================================= */
class Renderer{
  constructor(assets, animBus){
    this.assets=assets;
    this.animBus=animBus;

    this.boardEl=document.getElementById("board");
    this.pieceLayer=document.getElementById("pieceLayer");
    this.fxLayer=document.getElementById("fxLayer");

    this.statusLine=document.getElementById("statusLine");
    this.turnSideEl=document.getElementById("turnSide");
    this.turnIndexEl=document.getElementById("turnIndex");
    this.hintEl=document.getElementById("hint");
    this.debugOut=document.getElementById("debugOut");

    this.promoModal=document.getElementById("promoModal");
    this.promoHint=document.getElementById("promoHint");

    this.flip=false;
    this.squareEls=[];
    this.pieceEls=new Map();

    this._buildBoard();
    this._wireAnimBus();
  }

  _buildBoard(){
    this.boardEl.innerHTML="";
    this.squareEls=[];
    for(let y=0;y<8;y++){
      for(let x=0;x<8;x++){
        const sq=document.createElement("div");
        sq.className="square " + (((x+y)%2===0) ? "light" : "dark");
        sq.dataset.x=String(x);
        sq.dataset.y=String(y);
        const c=document.createElement("div");
        c.className="coord";
        c.textContent=algebraic({x,y});
        sq.appendChild(c);
        this.boardEl.appendChild(sq);
        this.squareEls.push(sq);
      }
    }
  }

  setFlip(on){ this.flip=!!on; }
  setHint(t){ this.hintEl.textContent=t; }
  setDebug(obj){ this.debugOut.textContent=JSON.stringify(obj,null,2); }

  clearHighlights(){
    for(const el of this.squareEls) el.classList.remove("hl-move","hl-capture");
  }
  highlightMoves(legal){
    this.clearHighlights();
    for(const m of legal){
      const idx=posToIdx(m.to);
      const el=this.squareEls[idx];
      if(!el) continue;
      if(m.kind===MOVE_KIND.CAPTURE) el.classList.add("hl-capture");
      else el.classList.add("hl-move");
    }
    this.animBus.emit("highlight", {count:legal.length});
  }

  _coordToPixels(pos){
    const x=this.flip ? (7-pos.x) : pos.x;
    const y=this.flip ? (7-pos.y) : pos.y;
    const sq=parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--sq")) || 64;
    return {left:x*sq, top:y*sq, sq};
  }

  _unicodeGlyph(piece){
    const isW=piece.color==="w";
    switch(piece.type){
      case PIECE.K: return isW ? "♔" : "♚";
      case PIECE.Q: return isW ? "♕" : "♛";
      case PIECE.R: return isW ? "♖" : "♜";
      case PIECE.N: return isW ? "♘" : "♞";
      case PIECE.P: return isW ? "♙" : "♟";
      case PIECE.M: return "✦";
      default: return "?";
    }
  }

  _ensurePieceEl(piece){
    if(this.pieceEls.has(piece.id)) return this.pieceEls.get(piece.id);
    const el=document.createElement("div");
    el.className=`piece ${piece.color==="w" ? "white" : "black"} anim-move`;
    el.dataset.pieceId=piece.id;

    const glyph=document.createElement("div");
    glyph.className="glyph";
    el.appendChild(glyph);

    const stack=document.createElement("div");
    stack.className="status-stack";
    el.appendChild(stack);

    this.pieceLayer.appendChild(el);
    this.pieceEls.set(piece.id, el);
    return el;
  }

  _renderGlyph(piece, el){
    const glyph=el.querySelector(".glyph");
    if(!glyph) return;
    glyph.innerHTML="";
    const path=this.assets.piecePath(piece.type, piece.color);
    if(path){
      const img=document.createElement("img");
      img.alt=`${piece.color}${piece.type}`;
      img.loading="eager";
      img.src=path;
      img.onerror=()=>{ glyph.textContent=this._unicodeGlyph(piece); };
      glyph.appendChild(img);
    }else{
      glyph.textContent=this._unicodeGlyph(piece);
    }
  }

  _renderStatuses(piece, el){
    const stack=el.querySelector(".status-stack");
    if(!stack) return;
    stack.innerHTML="";
    const sts=[];
    if((piece.statuses?.frozen ?? 0) > 0) sts.push("frozen");
    if(piece.statuses?.armed) sts.push("armed");
    for(const st of sts){
      const def=this.assets.status[st];
      if(!def) continue;
      if(def.type==="css"){
        const ring=document.createElement("div");
        ring.className=`status-ring ${def.className}`;
        stack.appendChild(ring);
      }
    }
  }

  render(state){
    this.statusLine.textContent=`Phase: ${state.phase}`;
    this.turnSideEl.textContent=sideName(state.turn.side);
    this.turnIndexEl.textContent=String(state.turn.index);

    const aliveIds=new Set();
    for(const p of state.pieces){
      if(!p.alive) continue;
      aliveIds.add(p.id);
      const el=this._ensurePieceEl(p);
      this._renderGlyph(p, el);
      this._renderStatuses(p, el);
      const {left,top}=this._coordToPixels(p.pos);
      el.style.transform=`translate3d(${left}px, ${top}px, 0)`;
    }
    for(const [id,el] of Array.from(this.pieceEls.entries())){
      if(!aliveIds.has(id)){ el.remove(); this.pieceEls.delete(id); }
    }

    if(state.pending.needsPromotion){
      const req=state.pending.needsPromotion;
      this.promoModal.classList.remove("hidden");
      this.promoHint.textContent=`Bauer ${req.pieceId} auf ${algebraic(req.at)}.`;
      this.animBus.emit("promotionPopup", req);
    }else{
      this.promoModal.classList.add("hidden");
    }
  }

  getPieceElementById(pieceId){ return this.pieceEls.get(pieceId) || null; }

  _wireAnimBus(){
    this.animBus.on("pieceMove", ({pieceId, from, to})=>{
      const el=this.pieceEls.get(pieceId);
      if(!el) return;
      const b=this._coordToPixels(to);
      if(!from){
        el.style.transform=`translate3d(${b.left}px, ${b.top}px, 0)`;
        return;
      }
      const a=this._coordToPixels(from);
      el.style.transform=`translate3d(${a.left}px, ${a.top}px, 0)`;
      void el.offsetWidth;
      el.style.transform=`translate3d(${b.left}px, ${b.top}px, 0)`;
    });

    this.animBus.on("pieceExplode", ({at})=>{
      const marker=document.createElement("div");
      marker.className="piece anim-explode";
      marker.style.opacity="0.9";
      marker.style.fontSize="26px";
      marker.textContent="💥";
      const {left,top}=this._coordToPixels(at);
      marker.style.transform=`translate3d(${left}px, ${top}px, 0)`;
      this.fxLayer.appendChild(marker);
      marker.addEventListener("animationend", ()=>marker.remove(), {once:true});
    });

    this.animBus.on("pieceFreeze", ({at})=>{
      const marker=document.createElement("div");
      marker.className="piece anim-freeze";
      marker.style.opacity="0.9";
      marker.style.fontSize="24px";
      marker.textContent="❄";
      const {left,top}=this._coordToPixels(at);
      marker.style.transform=`translate3d(${left}px, ${top}px, 0)`;
      this.fxLayer.appendChild(marker);
      marker.addEventListener("animationend", ()=>marker.remove(), {once:true});
    });

    this.animBus.on("pieceUnfreeze", ({at})=>{
      const marker=document.createElement("div");
      marker.className="piece anim-pulse";
      marker.style.opacity="0.8";
      marker.style.fontSize="20px";
      marker.textContent="✧";
      const {left,top}=this._coordToPixels(at);
      marker.style.transform=`translate3d(${left}px, ${top}px, 0)`;
      this.fxLayer.appendChild(marker);
      marker.addEventListener("animationend", ()=>marker.remove(), {once:true});
    });
  }
}

/* =========================================================
   Controller: input & flow
========================================================= */
class Controller{
  constructor(engine, renderer, audioBus, animBus){
    this.engine=engine;
    this.renderer=renderer;
    this.audio=audioBus;
    this.anim=animBus;

    this.drag = {
      active:false,
      pieceId:null,
      startPos:null,    // {x,y}
      pointerId:null,
      lastTarget:null,  // {x,y}
      wasDragged:false
    };

    this._wireUI();
    this._wireBoard();
    this._wirePromotion();
    this._renderAll("init");
  }

  _wireUI(){
    document.getElementById("btnCancel").addEventListener("click", ()=>{
      const r=this.engine.cancelTurn();
      if(r.ok){ this.renderer.setHint("Zug abgebrochen."); this._renderAll("cancel"); }
      else this.renderer.setHint(`Abbruch nicht möglich: ${r.error}`);
    });

    document.getElementById("btnCommit").addEventListener("click", ()=>{
      const r=this.engine.commitTurn();
      if(!r.ok){ this.renderer.setHint(`Commit nicht möglich: ${r.error}`); return; }
      this._applyResolutionEvents(r.event.resolution.events);
      this._renderAll("commit");
      const S=this.engine.getState();
      if(S.game.ended) this.renderer.setHint(`Spielende. Sieger: ${sideName(S.game.winner)}.`);
      else this.renderer.setHint(`Commit. ${sideName(S.turn.side)} am Zug.`);
    });

    document.getElementById("btnUndo").addEventListener("click", ()=>{
      const r=this.engine.undo();
      if(r.ok){ this.renderer.setHint("Undo."); this._renderAll("undo"); }
      else this.renderer.setHint(`Undo nicht möglich: ${r.error}`);
    });

    document.getElementById("btnFlip").addEventListener("click", ()=>{
      this.renderer.setFlip(!this.renderer.flip);
      this._renderAll("flip");
    });

    document.getElementById("btnWeDo").addEventListener("click", ()=>{
      this.renderer.setHint("WeDo: Dummy.");
    });

    document.getElementById("btnDump").addEventListener("click", ()=>{
      this.renderer.setDebug(this.engine.dumpState());
    });

    document.getElementById("btnReset").addEventListener("click", ()=>{
      this.engine.reset();
      this.renderer.setHint("Reset.");
      this._renderAll("reset");
    });
  }

  _wireBoard(){
    const board=document.getElementById("board");
    const pieceLayer=document.getElementById("pieceLayer");

    // Select on click/tap (single)
    board.addEventListener("click", (ev)=>{
      const sq=ev.target.closest(".square");
      if(!sq) return;
      const x=Number(sq.dataset.x), y=Number(sq.dataset.y);

      // prevent click after drag
      if(this.drag.wasDragged){ this.drag.wasDragged=false; return; }

      const r=this.engine.selectSquare(x,y);
      if(!r.ok){ this.renderer.setHint(`Aktion nicht möglich: ${r.error}`); return; }
      this._handleEngineEvent(r.event);
      this._renderAll("select");
    });

    // Execute on doubleclick / doubletap
    board.addEventListener("dblclick", (ev)=>{
      const sq=ev.target.closest(".square");
      if(!sq) return;
      const x=Number(sq.dataset.x), y=Number(sq.dataset.y);
      const r=this.engine.executeOnSquare(x,y);
      if(!r.ok){ this.renderer.setHint(`Nicht ausführbar: ${r.error}`); return; }
      this._handleEngineEvent(r.event);
      this._renderAll("execute");
    });

    // Rook throw drag (pointer events on piece layer)
    pieceLayer.addEventListener("pointerdown", (ev)=>{
      const el=ev.target.closest(".piece");
      if(!el) return;
      const pieceId=el.dataset.pieceId;
      const S=this.engine.getState();
      const p=S.pieces.find(pp=>pp.id===pieceId);
      if(!p || !p.alive) return;

      // only allow drag throw for LOADED rook of side to move
      if(!(p.type==="R" && p.rook.loaded && p.color===S.turn.side)) return;

      ev.preventDefault();
      el.setPointerCapture(ev.pointerId);

      // ensure rook is selected so legal throw squares are available
      const rSel=this.engine.selectSquare(p.pos.x, p.pos.y);
      if(!rSel.ok) return;
      this._handleEngineEvent(rSel.event);
      this._renderAll("selectRookForDrag");

      this.drag.active=true;
      this.drag.pieceId=pieceId;
      this.drag.startPos={...p.pos};
      this.drag.pointerId=ev.pointerId;
      this.drag.lastTarget=null;
      this.drag.wasDragged=false;
    });

    pieceLayer.addEventListener("pointermove", (ev)=>{
      if(!this.drag.active || ev.pointerId!==this.drag.pointerId) return;
      ev.preventDefault();
      this.drag.wasDragged=true;

      const target=this._pointerToBoardSquare(ev.clientX, ev.clientY);
      if(!target) return;
      this.drag.lastTarget=target;

      // preview highlight: only show throws when dragging
      const S=this.engine.getState();
      const legal=S.selection.legal.filter(m=>m.kind===MOVE_KIND.THROW);
      this.renderer.highlightMoves(legal);
    });

    pieceLayer.addEventListener("pointerup", (ev)=>{
      if(!this.drag.active || ev.pointerId!==this.drag.pointerId) return;
      ev.preventDefault();

      const S=this.engine.getState();
      const rook=S.pieces.find(pp=>pp.id===this.drag.pieceId);
      const start=this.drag.startPos;
      const target=this.drag.lastTarget || this._pointerToBoardSquare(ev.clientX, ev.clientY);

      this.drag.active=false;
      this.drag.pointerId=null;

      // must be exactly 2 squares orthogonal from rook position
      if(rook && target){
        const dx=target.x-start.x, dy=target.y-start.y;
        const ok = (Math.abs(dx)===2 && dy===0) || (Math.abs(dy)===2 && dx===0);
        if(ok){
          const r=this.engine.executeOnSquare(target.x, target.y);
          if(r.ok){
            this._handleEngineEvent(r.event);
            this._renderAll("rookThrow");
            return;
          }
        }
      }
      // if not a valid throw, keep selection (no action)
      this.renderer.setHint("Wurf nicht ausgeführt (nur exakt 2 Felder orthogonal).");
      this._renderAll("rookThrowNoop");
    });

    pieceLayer.addEventListener("pointercancel", (ev)=>{
      if(!this.drag.active || ev.pointerId!==this.drag.pointerId) return;
      this.drag.active=false;
      this.drag.pointerId=null;
      this._renderAll("dragCancel");
    });
  }

  _pointerToBoardSquare(clientX, clientY){
    const board=document.getElementById("board");
    const rect=board.getBoundingClientRect();
    const x=clientX-rect.left;
    const y=clientY-rect.top;
    if(x<0 || y<0 || x>rect.width || y>rect.height) return null;
    const sq=rect.width/8;
    let fx=Math.floor(x/sq);
    let fy=Math.floor(y/sq);
    fx=clamp(fx,0,7); fy=clamp(fy,0,7);
    // squares are logical; flip only affects rendering of pieces, not board coords
    return {x:fx,y:fy};
  }

  _wirePromotion(){
    const modal=document.getElementById("promoModal");
    modal.addEventListener("click", (ev)=>{
      const btn=ev.target.closest("button[data-promo]");
      if(!btn) return;
      const promoteTo=btn.dataset.promo;
      const S=this.engine.getState();
      const req=S.pending.needsPromotion;
      if(!req) return;
      const r=this.engine.choosePromotion(req.pieceId, promoteTo);
      if(!r.ok){ this.renderer.setHint(`Promotion nicht möglich: ${r.error}`); return; }
      this.renderer.setHint(`Promotion: ${req.pieceId} → ${promoteTo}.`);
      this._renderAll("promotion");
    });
  }

  _handleEngineEvent(event){
    if(!event) return;
    const S=this.engine.getState();

    if(event.type==="selected" || event.type==="selectedFrozen"){
      this.renderer.highlightMoves(S.selection.legal);
      if(event.type==="selected") this.renderer.setHint(`Selektiert: ${event.pieceId}. Ziel-Feld doppelklicken.`);
      else this.renderer.setHint(`Eingefroren: ${event.pieceId}. Keine Züge.`);
      return;
    }
    if(event.type==="selectionCleared"){
      this.renderer.clearHighlights();
      return;
    }

    if(event.type==="action" || event.type==="subaction"){
      for(const e of (event.events ?? [])) this._dispatchGameEvent(e);
      this.renderer.clearHighlights();
      return;
    }
  }

  _dispatchGameEvent(e){
    switch(e.type){
      case "pieceMove":
        this.anim.emit("pieceMove", e);
        break;
      case "capture":
        // render update removes piece
        break;
      case "freeze":
        this.anim.emit("pieceFreeze", {at:e.at});
        break;
      case "unfreeze":
        this.anim.emit("pieceUnfreeze", {at:e.at});
        break;
      case "explode":
      case "throwImpactExplode":
        this.anim.emit("pieceExplode", {at:e.at, removedIds:e.removedIds});
        break;
      case "queenSwapAvailable":
        this.renderer.setHint("Dame hat geschlagen. Optional: eigene Figur doppelklicken zum Swap. Sonst Commit.");
        break;
      case "rookLoadedPawn":
        this.renderer.setHint("Turm hat einen Bauern geschlagen und ist geladen. Zug endet. Nächster Zug: Drag=Wurf oder normal ziehen.");
        break;
      case "swap":
        this.renderer.setHint("Swap ausgeführt.");
        break;
      default:
        break;
    }
  }

  _applyResolutionEvents(events){
    for(const e of events){
      if(e.type==="explode"){
        this.anim.emit("pieceExplode", {at:e.at, removedIds:e.removedIds});
      }
      if(e.type==="unfreeze"){
        this.anim.emit("pieceUnfreeze", {at:e.at, pieceId:e.pieceId});
      }
    }
  }

  _renderAll(reason){
    const S=this.engine.getState();
    this.renderer.render(S);

    if(S.selection.selectedId) this.renderer.highlightMoves(S.selection.legal);

    document.getElementById("btnUndo").disabled = !this.engine.canUndo();
    document.getElementById("btnCommit").disabled = !!S.pending.needsPromotion;

    const cancelDisabled = (this.engine.undoStack?.length ?? 0)===0 && !S.selection.selectedId;
    document.getElementById("btnCancel").disabled = cancelDisabled;

    if(S.game.ended){
      this.renderer.setHint(`Spielende. Sieger: ${sideName(S.game.winner)} (Eliminierung).`);
    }
  }
}

/* =========================================================
   Bootstrap
========================================================= */
(function main(){
  const assets=new AssetRegistry();
  const audio=new AudioBus();
  const anim=new AnimBus();
  const voice=new VoiceBus();

  const engine=new ChaosSchachEngine();
  const renderer=new Renderer(assets, anim);
  const controller=new Controller(engine, renderer, audio, anim);

  window.ChaosSchach={ engine, renderer, controller, dumpState:()=>engine.dumpState() };
})();
