import { DIE_METADATA, type DiePiece } from '../shared/daily.ts';
import type { Side } from '../shared/engine.ts';
import { PIECE_IMAGES } from './pieces.ts';

type DieState = 'playable' | 'spent' | 'unavailable';

export function createDie(
  face: DiePiece,
  side: Side,
  state?: DieState,
): HTMLElement {
  const slot = document.createElement('span');
  slot.className = 'die-slot';
  slot.setAttribute('role', 'img');
  const name = DIE_METADATA[face].label;
  slot.setAttribute('aria-label', state ? `${name}, ${state}` : name);
  if (state) slot.classList.add(state);

  const tile = document.createElement('span');
  tile.className = 'die-face';
  const piece = document.createElement('img');
  piece.src = PIECE_IMAGES[side === 'w' ? face : face.toLowerCase()]!;
  piece.alt = '';
  piece.draggable = false;
  tile.append(piece);
  slot.append(tile);
  return slot;
}
