import type { AIAdapter } from './types'

export class OpenAIAdapter implements AIAdapter {
  async handleMessage(phone: string, text: string): Promise<string> {
    throw new Error(
      'OpenAI adapter not yet implemented. Set AI_PROVIDER=claude to use Claude.'
    )
  }
}
