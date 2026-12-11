import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  parseToolCalls,
  TOOL_CLOSE,
  TOOL_OPEN,
  ToolCallParser,
  toolCallBlock,
  toolInstructions,
} from "../src/toolcalls.js";

const block = (name, args) => `${TOOL_OPEN}{"name":"${name}","arguments":${args}}${TOOL_CLOSE}`;

/** Feed chunks through a parser and collect what it emits. */
function run(chunks) {
  const parser = new ToolCallParser();
  const text = [];
  const calls = [];
  const onText = (t) => text.push(t);
  const onCall = (index, id, name, args) => calls.push({ index, id, name, args });
  for (const chunk of chunks) parser.feed(chunk, onText, onCall);
  parser.flush(onText, onCall);
  return { text: text.join(""), calls, sawToolCall: parser.sawToolCall };
}

describe("toolInstructions", () => {
  it("lists each tool with its schema", () => {
    const text = toolInstructions([
      { name: "click", description: "Click", parameters: { type: "object" } },
    ]);
    assert.match(text, /# Tool calling protocol/);
    assert.match(text, /- click: Click\n {2}input schema: \{"type":"object"\}/);
  });
});

describe("toolCallBlock", () => {
  it("renders string and object arguments", () => {
    assert.equal(toolCallBlock("f", '{"a":1}'), block("f", '{"a":1}'));
    assert.equal(toolCallBlock("f", { a: 1 }), block("f", '{"a":1}'));
    assert.equal(toolCallBlock("f", undefined), block("f", "{}"));
    assert.equal(toolCallBlock("f", ""), block("f", "{}"));
  });
});

describe("ToolCallParser", () => {
  it("passes plain text through", () => {
    const { text, calls } = run(["hello ", "world"]);
    assert.equal(text, "hello world");
    assert.deepEqual(calls, []);
  });

  it("parses a tool call with surrounding text", () => {
    const { text, calls, sawToolCall } = run([`before ${block("click", '{"s":"#go"}')} after`]);
    assert.equal(text, "before  after");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, "click");
    assert.equal(calls[0].args, '{"s":"#go"}');
    assert.equal(calls[0].index, 0);
    assert.match(calls[0].id, /^call_[0-9a-f]{8}_0$/);
    assert.equal(sawToolCall, true);
  });

  it("parses multiple calls with increasing indices", () => {
    const { calls } = run([block("a", "{}") + block("b", "{}")]);
    assert.deepEqual(
      calls.map((c) => [c.index, c.name]),
      [
        [0, "a"],
        [1, "b"],
      ],
    );
  });

  it("handles a block split across many chunks", () => {
    const whole = `x${block("click", '{"s":"#go"}')}y`;
    for (const size of [1, 3, 7]) {
      const chunks = [];
      for (let i = 0; i < whole.length; i += size) chunks.push(whole.slice(i, i + size));
      const { text, calls } = run(chunks);
      assert.equal(text, "xy", `chunk size ${size}`);
      assert.equal(calls.length, 1, `chunk size ${size}`);
    }
  });

  it("does not leak a partial open tag while waiting for more input", () => {
    const parser = new ToolCallParser();
    const text = [];
    parser.feed("hello [tool_c", (t) => text.push(t), () => {});
    assert.equal(text.join(""), "hello ");
  });

  it("emits an invalid block as raw text", () => {
    const { text, calls } = run([`${TOOL_OPEN}not json${TOOL_CLOSE}`]);
    assert.equal(text, `${TOOL_OPEN}not json${TOOL_CLOSE}`);
    assert.deepEqual(calls, []);
  });

  it("salvages an unterminated block at end of stream", () => {
    const { text, calls } = run([`${TOOL_OPEN}{"name":"click","arguments":{}}`]);
    assert.equal(text, "");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, "click");
  });

  it("salvages a block with a truncated close tag", () => {
    const { calls } = run([`${TOOL_OPEN}{"name":"click","arguments":{}}[/tool_c`]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, "click");
  });

  it("flushes unparseable trailing content as text", () => {
    const { text, calls } = run([`${TOOL_OPEN}{"name":`]);
    assert.equal(text, `${TOOL_OPEN}{"name":`);
    assert.deepEqual(calls, []);
  });

  it("parses Claude's native XML format, typed by the tool schema", () => {
    const xml =
      'ok <function_calls>\n<invoke name="bash">\n<parameter name="command">ls 2>&1 | head</parameter>\n' +
      '<parameter name="timeout">30</parameter>\n<parameter name="note">{"a":1}</parameter>\n</invoke>\n</function_calls>';
    const tools = [{ name: "bash", parameters: { properties: { command: { type: "string" }, note: { type: "string" } } } }];
    for (const size of [1, 5, xml.length]) {
      const chunks = [];
      for (let i = 0; i < xml.length; i += size) chunks.push(xml.slice(i, i + size));
      const parser = new ToolCallParser(tools);
      const text = [];
      const calls = [];
      for (const c of chunks) parser.feed(c, (t) => text.push(t), (...a) => calls.push(a));
      parser.flush((t) => text.push(t), (...a) => calls.push(a));
      assert.equal(text.join("").trim(), "ok", `chunk size ${size}`);
      assert.equal(calls.length, 1);
      assert.equal(calls[0][2], "bash");
      assert.deepEqual(JSON.parse(calls[0][3]), { command: "ls 2>&1 | head", timeout: 30, note: '{"a":1}' });
    }
  });

  it("repairs unescaped quotes and raw line breaks inside JSON strings", () => {
    const reply =
      '[tool_call]{"name":"bash","arguments":{"command":"cd backoffice && bd close av-rcqa --reason \'Unpatched fails with "dest.on is not a\n function". tar 7.x not an option.\' 2>&1 | tail -2; echo "a, b" "x""}}[/tool_call]';
    const { text, calls } = run([reply]);
    assert.equal(text, "");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, "bash");
    assert.equal(
      JSON.parse(calls[0].args).command,
      'cd backoffice && bd close av-rcqa --reason \'Unpatched fails with "dest.on is not a\n function". tar 7.x not an option.\' 2>&1 | tail -2; echo "a, b" "x"',
    );
  });

  it("drops a stray closing bracket after the arguments", () => {
    const reply =
      ' [tool_call]{"name":"bash","arguments":{"command":"bd close av-mol-72yk --reason=\'No changes this round\' 2>&1 | tail -1; bd list --label=coderabbit\n --label=pr-1865 2>&1 | head","timeout":300}]}[/tool_call]';
    const { text, calls } = run([reply]);
    assert.equal(text, " ");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, "bash");
    assert.deepEqual(JSON.parse(calls[0].args), {
      command:
        "bd close av-mol-72yk --reason='No changes this round' 2>&1 | tail -1; bd list --label=coderabbit\n --label=pr-1865 2>&1 | head",
      timeout: 300,
    });
  });

  it("parses blocks tagged with a known tool's name", () => {
    const command =
      'cd /repo && DIR=/tmp/x && mkdir -p $DIR &&\n scripts/alerts.py --severity high critical > DIR/report.txt 2 >DIR/report.err; echo\n' +
      " report_exit=$?; gh api --paginate /repos/a/b/dependabot/alerts -f state=open\n" +
      ` --jq '.[] | select(.dependency.manifest_path | startswith("backend/")) | {number, severity:\n .security_advisory.severity}' > DIR/alerts.jsonl; echo apiₑxit =?; head -c 4000 $DIR/report.txt`;
    const reply = `ok [bash]${JSON.stringify({ command }).replaceAll("\\n", "\n").replaceAll('\\"', '"')}\n[/bash] [other]{}[/other]`;
    const tools = [{ name: "bash", parameters: { properties: { command: { type: "string" } } } }];
    for (const size of [1, 4, reply.length]) {
      const chunks = [];
      for (let i = 0; i < reply.length; i += size) chunks.push(reply.slice(i, i + size));
      const parser = new ToolCallParser(tools);
      const text = [];
      const calls = [];
      for (const c of chunks) parser.feed(c, (t) => text.push(t), (...a) => calls.push(a));
      parser.flush((t) => text.push(t), (...a) => calls.push(a));
      assert.equal(text.join(""), "ok  [other]{}[/other]", `chunk size ${size}`);
      assert.equal(calls.length, 1);
      assert.equal(calls[0][2], "bash");
      assert.deepEqual(JSON.parse(calls[0][3]), { command });
    }
  });

  it("salvages an unterminated tool-name block at end of stream", () => {
    const { toolCalls } = parseToolCalls('[bash]{"command":"ls"}[/ba', [{ name: "bash" }]);
    assert.equal(toolCalls.length, 1);
    assert.deepEqual(JSON.parse(toolCalls[0].arguments), { command: "ls" });
  });

  it("parses XML blocks tagged with a known tool's name", () => {
    const command =
      'cd backoffice && grep -n "openapi-zod-client\\|\\"axios\\"\\|generate" package.json; find . -name\n' +
      " server.api.ts -not -path '*/node_modules/*'; ls src/generated 2>/dev/null; git log --oneline -3 -- src/generated";
    const reply = `ok <bash>\n <parameter name="command">${command}</parameter>\n </bash> <other></other> <bash>prose</bash>`;
    const tools = [
      { name: "bash", parameters: { properties: { command: { type: "string" } } } },
      { name: "other" },
    ];
    for (const size of [1, 4, reply.length]) {
      const chunks = [];
      for (let i = 0; i < reply.length; i += size) chunks.push(reply.slice(i, i + size));
      const parser = new ToolCallParser(tools);
      const text = [];
      const calls = [];
      for (const c of chunks) parser.feed(c, (t) => text.push(t), (...a) => calls.push(a));
      parser.flush((t) => text.push(t), (...a) => calls.push(a));
      assert.equal(text.join(""), "ok   <bash>prose</bash>", `chunk size ${size}`);
      assert.deepEqual(
        calls.map((c) => [c[2], JSON.parse(c[3])]),
        [
          ["bash", { command }],
          ["other", {}],
        ],
      );
    }
  });

  it("parses a JSON body in a block tagged with a known tool's name", () => {
    const command = String.raw`cd /home/tom/data/autovio-monorepo.worktrees/deps-backend-high-5/backend;
 P=.venv/lib/python3.12/site-packages/datamodel_code_generator; grep -rln 'class GenerateConfigDict' $P | head -3; grep -rn -E
 '^\s+(output_datetime_class|use_union_operator|use_standard_collections|enum_field_as_literal|formatters|output_model_type|target_python_versio
 n|allow_extra_fields|extra_fields)\b' $(grep -rln 'class GenerateConfigDict' $P | head -1) | head -20; grep -n -E '^class
 (DatetimeClassType|Formatter|DataModelType|PythonVersion|LiteralType)\b' -r $P | head`;
    const reply = ` <bash>{"command":"${command}","timeout":120}</bash>`;
    const { text, toolCalls } = parseToolCalls(reply, [{ name: "bash" }]);
    assert.equal(text, " ");
    assert.equal(toolCalls.length, 1);
    assert.equal(toolCalls[0].name, "bash");
    assert.deepEqual(JSON.parse(toolCalls[0].arguments), { command, timeout: 120 });
  });

  it("defaults null arguments to an empty object", () => {
    const { calls } = run([block("f", "null")]);
    assert.equal(calls[0].args, "{}");
  });
});

describe("parseToolCalls", () => {
  it("splits a complete reply into text and calls", () => {
    const { text, toolCalls } = parseToolCalls(`ok ${block("a", '{"x":1}')}`);
    assert.equal(text, "ok ");
    assert.equal(toolCalls.length, 1);
    assert.deepEqual(JSON.parse(toolCalls[0].arguments), { x: 1 });
  });
});
