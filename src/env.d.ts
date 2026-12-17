/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_ALLOW_LOCAL_DEMO?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
