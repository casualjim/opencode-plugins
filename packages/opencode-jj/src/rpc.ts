import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";

const { toStandardSchemaV1: standard, Struct, String, Boolean, Array, optionalKey, Literals } = Schema;
const session = { sessionID: String };

export const Jj = Rpc.define({
  id: "jj",
  methods: {
    status: {
      input: standard(Struct(session)),
      output: standard(Struct({ text: optionalKey(String), warning: Boolean })),
    },
    checkpoints: {
      input: standard(Struct(session)),
      output: standard(Struct({
        checkpoints: Array(Struct({ id: String, label: String, hasAfter: Boolean })),
        canUndo: Boolean,
      })),
    },
    restore: {
      input: standard(Struct({ ...session, id: String, after: Boolean })),
      output: standard(Struct({ ok: Boolean, message: String })),
    },
  },
  events: {
    notice: {
      schema: standard(Struct({ ...session, text: String, kind: Literals(["info", "warning", "error"]) })),
    },
    progress: {
      schema: standard(Struct({ ...session, key: String, text: optionalKey(String) })),
    },
    copy: { schema: standard(Struct({ ...session, text: String })) },
  },
});
