// Cloudflare Worker の入口。中身は gate.ts（テストしやすいよう分けている）
// ここで default 以外を export しない（Cloudflare が別の入口と見なしてしまうため）
import { handle, type Env } from './gate.ts'

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handle(request, env)
  },
}
