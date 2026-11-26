import type { LunaApi } from './index'

declare global {
  interface Window {
    luna: LunaApi
  }
}

export {}
