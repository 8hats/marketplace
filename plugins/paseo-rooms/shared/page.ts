// The two calls between the page and the plugin. Paseo parses the input in the plugin and the output in the app.
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const json = z.object({ json: z.string() });

/** Every connection and the list of one of them: of `agent`, or of the picked one. May note unsorted messages seen in the room and load older unsorted ones on request. */
export const read = defineRpc({
  name: "requests.read",
  input: z.object({ agent: z.string().max(200).optional(), load_older_unsorted: z.boolean().optional(), chosen: z.boolean().optional() }),
  output: json,
});

/** Closes or reopens one row for a person. Only this computer knows it. */
export const mark = defineRpc({
  name: "requests.mark",
  input: z.object({ agent: z.string().max(200), row: z.string().max(200), state: z.enum(["open", "closed"]), name: z.string().max(200) }),
  output: json,
});
