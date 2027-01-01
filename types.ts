export interface Server {
  protocol: "http" | "https"
  url: string
  token?: string
}
