import type {
  ApiErrorDTO,
  AppRuntimeMode,
  BoardResponseDTO,
  CreateNotePlacement,
  CreateNoteResponseDTO,
  DeleteNoteResponseDTO,
  MoveNoteResponseDTO,
  MoveStackResponseDTO,
  NoteImageUpdate,
  NotePlacement,
  NoteStyle,
  StackDTO,
  UndoNoteResponseDTO,
  UpdateNoteResponseDTO,
} from '../shared/types';
import {
  createDemoNote,
  deleteDemoNote,
  listDemoStacks,
  moveDemoNote,
  moveDemoStack,
  undoDemoDeleteNote,
  updateDemoNote,
} from './demo-store';
import { getOrCreateOwnerToken } from './token';

const OWNER_TOKEN_HEADER = 'X-MandouBem-Token';

export interface BoardClientState {
  runtimeMode: AppRuntimeMode;
  mediaConfigured: boolean;
  stacks: StackDTO[];
  errorMessage: string | null;
}

function isLocalDemoAllowed(): boolean {
  return import.meta.env.DEV || import.meta.env.VITE_ALLOW_LOCAL_DEMO === 'true';
}

async function parseErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const data = (await response.json()) as Partial<ApiErrorDTO>;
    if (typeof data.message === 'string' && data.message.trim().length > 0) {
      return data.message;
    }
  } catch {
    // Corpo não-JSON
  }
  return fallback;
}

export class BoardApiClient {
  private runtimeMode: AppRuntimeMode = 'remote';
  private mediaConfigured = true;

  getRuntimeMode(): AppRuntimeMode {
    return this.runtimeMode;
  }

  isMediaConfigured(): boolean {
    return this.mediaConfigured;
  }

  async loadBoard(): Promise<BoardClientState> {
    const token = getOrCreateOwnerToken();
    try {
      const response = await fetch('/api/board?limit=200&offset=0', {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          [OWNER_TOKEN_HEADER]: token,
        },
      });

      const contentType = response.headers.get('Content-Type') ?? '';

      // Em dev Vite puro sem Worker, /api/board retorna 404 HTML ou 503 sem D1
      if (!response.ok || !contentType.includes('application/json')) {
        if (isLocalDemoAllowed()) {
          this.runtimeMode = 'demo-local';
          this.mediaConfigured = true;
          return {
            runtimeMode: 'demo-local',
            mediaConfigured: true,
            stacks: listDemoStacks(),
            errorMessage: null,
          };
        }

        // Em produção: fail-closed, NUNCA cai silenciosamente em modo demo
        const message = contentType.includes('application/json')
          ? await parseErrorMessage(
              response,
              'Backend de produção não configurado ou indisponível.',
            )
          : 'Backend de produção não configurado. Operações de escrita estão bloqueadas.';
        this.runtimeMode = 'unconfigured-production';
        this.mediaConfigured = false;
        return {
          runtimeMode: 'unconfigured-production',
          mediaConfigured: false,
          stacks: [],
          errorMessage: message,
        };
      }

      const data = (await response.json()) as BoardResponseDTO;
      this.runtimeMode = 'remote';
      this.mediaConfigured = data.mode.mediaConfigured;
      return {
        runtimeMode: 'remote',
        mediaConfigured: data.mode.mediaConfigured,
        stacks: data.stacks,
        errorMessage: null,
      };
    } catch {
      if (isLocalDemoAllowed()) {
        this.runtimeMode = 'demo-local';
        this.mediaConfigured = true;
        return {
          runtimeMode: 'demo-local',
          mediaConfigured: true,
          stacks: listDemoStacks(),
          errorMessage: null,
        };
      }

      this.runtimeMode = 'unconfigured-production';
      this.mediaConfigured = false;
      return {
        runtimeMode: 'unconfigured-production',
        mediaConfigured: false,
        stacks: [],
        errorMessage:
          'Não foi possível conectar ao servidor do mural. Operações de escrita estão bloqueadas.',
      };
    }
  }

  async createNote(
    message: string,
    placement: CreateNotePlacement,
    imageFile: File | null,
    style?: NoteStyle,
  ): Promise<CreateNoteResponseDTO> {
    if (this.runtimeMode === 'demo-local') {
      return createDemoNote(message, placement, imageFile, style);
    }

    if (this.runtimeMode === 'unconfigured-production') {
      throw new Error(
        'O servidor de produção não está configurado. Não é possível salvar recados.',
      );
    }

    const token = getOrCreateOwnerToken();
    let response: Response;

    if (imageFile) {
      const form = new FormData();
      form.append('message', message);
      form.append('placement', JSON.stringify(placement));
      if (style) {
        form.append('style', JSON.stringify(style));
      }
      form.append('image', imageFile);

      response = await fetch('/api/notes', {
        method: 'POST',
        headers: {
          [OWNER_TOKEN_HEADER]: token,
        },
        body: form,
      });
    } else {
      response = await fetch('/api/notes', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [OWNER_TOKEN_HEADER]: token,
        },
        body: JSON.stringify(style ? { message, placement, style } : { message, placement }),
      });
    }

    if (!response.ok) {
      const errMsg = await parseErrorMessage(
        response,
        'Não foi possível salvar o recado. Seu texto foi mantido.',
      );
      throw new Error(errMsg);
    }

    return (await response.json()) as CreateNoteResponseDTO;
  }

  async moveNote(
    noteId: string,
    placement: NotePlacement,
  ): Promise<MoveNoteResponseDTO> {
    if (this.runtimeMode === 'demo-local') {
      return moveDemoNote(noteId, placement);
    }

    if (this.runtimeMode === 'unconfigured-production') {
      throw new Error('Operação indisponível sem backend configurado.');
    }

    const token = getOrCreateOwnerToken();
    const response = await fetch(`/api/notes/${encodeURIComponent(noteId)}/move`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [OWNER_TOKEN_HEADER]: token,
      },
      body: JSON.stringify({ placement }),
    });

    if (!response.ok) {
      const errMsg = await parseErrorMessage(
        response,
        'Não foi possível mover o recado. A posição original foi mantida.',
      );
      throw new Error(errMsg);
    }

    return (await response.json()) as MoveNoteResponseDTO;
  }

  async moveStack(
    stackId: string,
    placement: NotePlacement,
  ): Promise<MoveStackResponseDTO> {
    if (this.runtimeMode === 'demo-local') {
      return moveDemoStack(stackId, placement);
    }

    if (this.runtimeMode === 'unconfigured-production') {
      throw new Error('Operação indisponível sem backend configurado.');
    }

    const token = getOrCreateOwnerToken();
    const response = await fetch(`/api/stacks/${encodeURIComponent(stackId)}/move`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [OWNER_TOKEN_HEADER]: token,
      },
      body: JSON.stringify({ placement }),
    });

    if (!response.ok) {
      const errMsg = await parseErrorMessage(
        response,
        'Não foi possível mover a pilha. A posição original foi mantida.',
      );
      throw new Error(errMsg);
    }

    return (await response.json()) as MoveStackResponseDTO;
  }

  async updateNote(
    noteId: string,
    message: string,
    style: NoteStyle | undefined,
    imageAction: NoteImageUpdate,
  ): Promise<UpdateNoteResponseDTO> {
    if (this.runtimeMode === 'demo-local') {
      return updateDemoNote(noteId, message, style, imageAction);
    }

    if (this.runtimeMode === 'unconfigured-production') {
      throw new Error('Operação indisponível sem backend configurado.');
    }

    const token = getOrCreateOwnerToken();
    let response: Response;

    if (imageAction.kind === 'replace') {
      const form = new FormData();
      form.append('message', message);
      if (style) {
        form.append('style', JSON.stringify(style));
      }
      form.append('image', imageAction.file);

      response = await fetch(`/api/notes/${encodeURIComponent(noteId)}`, {
        method: 'PATCH',
        headers: {
          [OWNER_TOKEN_HEADER]: token,
        },
        body: form,
      });
    } else {
      response = await fetch(`/api/notes/${encodeURIComponent(noteId)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          [OWNER_TOKEN_HEADER]: token,
        },
        body: JSON.stringify({
          message,
          ...(style ? { style } : {}),
          ...(imageAction.kind === 'remove' ? { removeImage: true } : {}),
        }),
      });
    }

    if (!response.ok) {
      const errMsg = await parseErrorMessage(
        response,
        'Não foi possível salvar as alterações do recado.',
      );
      throw new Error(errMsg);
    }

    return (await response.json()) as UpdateNoteResponseDTO;
  }

  async deleteNote(noteId: string): Promise<DeleteNoteResponseDTO> {
    if (this.runtimeMode === 'demo-local') {
      return deleteDemoNote(noteId);
    }

    if (this.runtimeMode === 'unconfigured-production') {
      throw new Error('Operação indisponível sem backend configurado.');
    }

    const token = getOrCreateOwnerToken();
    const response = await fetch(`/api/notes/${encodeURIComponent(noteId)}`, {
      method: 'DELETE',
      headers: {
        [OWNER_TOKEN_HEADER]: token,
      },
    });

    if (!response.ok) {
      const errMsg = await parseErrorMessage(
        response,
        'Não foi possível remover este recado.',
      );
      throw new Error(errMsg);
    }

    return (await response.json()) as DeleteNoteResponseDTO;
  }

  async undoDeleteNote(noteId: string): Promise<UndoNoteResponseDTO> {
    if (this.runtimeMode === 'demo-local') {
      return undoDemoDeleteNote(noteId);
    }

    if (this.runtimeMode === 'unconfigured-production') {
      throw new Error('Operação indisponível sem backend configurado.');
    }

    const token = getOrCreateOwnerToken();
    const response = await fetch(`/api/notes/${encodeURIComponent(noteId)}/undo`, {
      method: 'POST',
      headers: {
        [OWNER_TOKEN_HEADER]: token,
      },
    });

    if (!response.ok) {
      const errMsg = await parseErrorMessage(
        response,
        'Não foi possível desfazer a remoção.',
      );
      throw new Error(errMsg);
    }

    return (await response.json()) as UndoNoteResponseDTO;
  }
}
