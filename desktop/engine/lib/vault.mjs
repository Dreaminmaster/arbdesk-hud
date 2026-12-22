// macOS handoff uses session-only credentials. No persistent secret is accepted.
import {problem} from './exchange.mjs';
export const canRemember=false;
export function seal(){throw problem('Mac 版仅在本次运行期间保留 API，请取消保存选项');}
export function unseal(){throw problem('Mac 版无法读取其他设备的密钥，请在本机重新接入');}
