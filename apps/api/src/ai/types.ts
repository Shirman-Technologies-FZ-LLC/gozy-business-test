export interface AIAdapter {
  handleMessage(
    phone:     string,
    text:      string,
    image?:    { base64: string; mimeType: string },
    document?: { base64: string; mimeType: string },
  ): Promise<string>
}
