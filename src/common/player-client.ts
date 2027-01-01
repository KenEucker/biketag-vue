import BikeTagClient from 'biketag'
import type { AxiosRequestConfig } from 'axios'

let authorizeUrl: string
let getAccessToken: (player: string) => Promise<string | undefined>

/** Keep Auth0 credentials out of SDK configuration, storage requests and signed URLs. */
export function configurePlayerAuthorization(url: string, provider: typeof getAccessToken) {
  authorizeUrl = url
  getAccessToken = provider
}

export class PlayerClient extends BikeTagClient {
  async plainRequest(options: AxiosRequestConfig = {}) {
    if (
      authorizeUrl &&
      options.url === authorizeUrl &&
      options.data?.p_id &&
      options.data.grant_type === 'biketag_origin_assertion'
    ) {
      const token = await getAccessToken(options.data.p_id)
      if (token) {
        options = { ...options, headers: { ...options.headers, Authorization: `Bearer ${token}` } }
      }
    }
    return super.plainRequest(options)
  }
}
