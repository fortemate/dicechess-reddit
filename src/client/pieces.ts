import blackBishop from '../../public/pieces/bB.svg';
import blackKing from '../../public/pieces/bK.svg';
import blackKnight from '../../public/pieces/bN.svg';
import blackPawn from '../../public/pieces/bP.svg';
import blackQueen from '../../public/pieces/bQ.svg';
import blackRook from '../../public/pieces/bR.svg';
import whiteBishop from '../../public/pieces/wB.svg';
import whiteKing from '../../public/pieces/wK.svg';
import whiteKnight from '../../public/pieces/wN.svg';
import whitePawn from '../../public/pieces/wP.svg';
import whiteQueen from '../../public/pieces/wQ.svg';
import whiteRook from '../../public/pieces/wR.svg';

export const PIECE_IMAGES: Readonly<Record<string, string>> = {
  B: whiteBishop,
  K: whiteKing,
  N: whiteKnight,
  P: whitePawn,
  Q: whiteQueen,
  R: whiteRook,
  b: blackBishop,
  k: blackKing,
  n: blackKnight,
  p: blackPawn,
  q: blackQueen,
  r: blackRook,
};
