import type { ConvMessage, ConvPage, DevSendResult } from "../../shared/conversation";
import type { ConversationStore } from "../conversation/conversation-store";
import type { DevSender } from "../conversation/dev-send";
import { convListOptsArg, convQueryArg, convRootArg, devMessageArg, sessionIdArg } from "./validate";

/** 对话另存 IPC（UI 重做第 4 层）：list / search 只读；send 是对话 tab 里发给开发 session 的话。id 可以是链上任意一段，转链根由被调的服务负责。 */
export function convHandlers(d: { conv: Pick<ConversationStore, "list" | "search">; devSend: Pick<DevSender, "send"> }): {
  list: (id: unknown, opts: unknown) => ConvPage;
  search: (id: unknown, query: unknown) => ConvMessage[];
  send: (id: unknown, text: unknown) => Promise<DevSendResult>;
} {
  return {
    list(id, opts) {
      const sid = sessionIdArg(id);
      const o = convListOptsArg(opts);
      return d.conv.list(sid, o);
    },
    search(id, query) {
      const sid = convRootArg(id);
      const q = convQueryArg(query);
      return d.conv.search(sid, q);
    },
    async send(id, text) {
      const sid = sessionIdArg(id);
      return d.devSend.send(sid, devMessageArg(text));
    },
  };
}
