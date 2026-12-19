export type PinColor =
  | 'crimson'
  | 'cobalt'
  | 'emerald'
  | 'tangerine'
  | 'violet'
  | 'teal'
  | 'amber';

export type NoteInkColor =
  | 'ink'
  | 'teal'
  | 'orange'
  | 'crimson'
  | 'cobalt'
  | 'violet'
  | 'emerald';

export type NoteFontSize = 'sm' | 'md' | 'lg';

export type NoteTextAlign = 'left' | 'center';

export type NotePaperColor = 'yellow' | 'pink' | 'blue' | 'green' | 'orange';

export interface TextRunStyle {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  color?: NoteInkColor;
  size?: NoteFontSize;
}

export interface TextRun extends TextRunStyle {
  text: string;
}

export interface NoteStyle {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  color: NoteInkColor;
  size: NoteFontSize;
  align: NoteTextAlign;
  /** Cor física do papel do post-it (5 opções; amarelo padrão) */
  paper?: NotePaperColor;
  /** Trechos formatados individualmente (palavras/letras com cor, tamanho e estilo próprios) */
  runs?: TextRun[];
}

export interface NoteDTO {
  id: string;
  stackId: string;
  message: string;
  style?: NoteStyle;
  imageUrl: string | null;
  createdAt: number;
  isOwned: boolean;
}

export interface StackDTO {
  id: string;
  /** Coordenada X normalizada no mural lógico (0..1000) */
  x: number;
  /** Coordenada Y normalizada no mural lógico (0..625) */
  y: number;
  pinColor: PinColor;
  /** Rotação leve determinística em graus (-3.4..+3.4) */
  rotation: number;
  createdAt: number;
  /** Quantidade real de recados na pilha */
  count: number;
  /** Recados ordenados do mais recente (índice 0 = frente) ao mais antigo */
  notes: NoteDTO[];
}

export type AppRuntimeMode = 'remote' | 'demo-local' | 'unconfigured-production';

export interface BoardResponseDTO {
  stacks: StackDTO[];
  totalStacks: number;
  totalNotes: number;
  hasMore: boolean;
  mode: {
    storageConfigured: boolean;
    mediaConfigured: boolean;
    appEnv: 'development' | 'production';
  };
}

export interface CreateNotePlacementNewStack {
  kind: 'new-stack';
  x: number;
  y: number;
}

export interface CreateNotePlacementMergeStack {
  kind: 'merge-stack';
  stackId: string;
  targetZone: 'pin' | 'edge';
}

export type CreateNotePlacement =
  | CreateNotePlacementNewStack
  | CreateNotePlacementMergeStack;

export type NotePlacement = CreateNotePlacement;

export interface CreateNoteResponseDTO {
  stack: StackDTO;
  note: NoteDTO;
}

export interface MoveNoteResponseDTO {
  movedNote: NoteDTO;
  sourceStackId: string;
  sourceStack: StackDTO | null;
  targetStack: StackDTO;
}

export interface MoveStackResponseDTO {
  sourceStackId: string;
  targetStack: StackDTO;
  merged: boolean;
}

export interface UpdateNoteResponseDTO {
  note: NoteDTO;
  stack: StackDTO;
}

export type NoteImageUpdate =
  | { kind: 'keep' }
  | { kind: 'remove' }
  | { kind: 'replace'; file: File };

export interface DeleteNoteResponseDTO {
  deletedNoteId: string;
  stackId: string;
  stackRemoved: boolean;
  undoExpiresAt: number;
}

export interface UndoNoteResponseDTO {
  restoredNote: NoteDTO;
  stack: StackDTO;
}

export interface ApiErrorDTO {
  error: string;
  message: string;
}

export interface DraftNote {
  message: string;
  style?: NoteStyle;
  imageFile: File | null;
  imagePreviewUrl: string | null;
}
