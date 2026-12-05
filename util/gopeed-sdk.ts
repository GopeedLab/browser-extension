// Pin both SDK sources to the same revision until the transport API is released.
export {
  default,
  ApiError,
  createHttpTransport
} from "@gopeed/sdk-source/packages/gopeed-rest/src/index"
export type {
  RestRequest,
  RestTransport
} from "@gopeed/sdk-source/packages/gopeed-rest/src/index"
