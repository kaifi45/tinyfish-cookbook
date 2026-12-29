// Use TinyFish Fetch, Agent, and Browser from one small CLI.
//
//   export TINYFISH_API_KEY=...
//   node main.mjs fetch https://example.com
//   node main.mjs agent https://example.com "Find the three cheapest plans"
//   node main.mjs browser https://example.com
//   node main.mjs close <session-id>

const AGENT_API = "https://agent.tinyfish.ai/v1/automation/run-sse";
const FETCH_API = "https://api.fetch.tinyfish.ai";
const BROWSER_API = "https://api.browser.tinyfish.ai";
const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    status: {
      type: "string",
      enum: ["success", "auth_required", "blocked", "incomplete"],
    },
    reason: { type: "string" },
    answer: { type: "string" },
  },
  required: ["status", "reason"],
};

function getTargetUrl(url) {
  let target;
  try {
    target = new URL(url);
  } catch {
    throw new Error(`Invalid URL: ${url}`);
  }
  if (!["http:", "https:"].includes(target.protocol)) {
    throw new Error("The URL must use http or https.");
  }
  return target.href;
}

async function checkResponse(response, action) {
  if (!response.ok) {
    throw new Error(`${action} failed: HTTP ${response.status} ${await response.text()}`);
  }
  return response;
}

export async function runFetch(url, apiKey) {
  if (!apiKey) throw new Error("Set TINYFISH_API_KEY before running TinyFish.");

  const response = await fetch(FETCH_API, {
    method: "POST",
    headers: { "X-API-Key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ urls: [getTargetUrl(url)], format: "markdown" }),
    signal: AbortSignal.timeout(150_000),
  });
  const result = await (await checkResponse(response, "TinyFish Fetch")).json();
  console.log(JSON.stringify(result, null, 2));
  if (result.errors?.length) process.exitCode = 1;
}

export async function createBrowserSession(url, apiKey) {
  if (!apiKey) throw new Error("Set TINYFISH_API_KEY before running TinyFish.");

  const response = await fetch(BROWSER_API, {
    method: "POST",
    headers: { "X-API-Key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ url: getTargetUrl(url), timeout_seconds: 300 }),
    signal: AbortSignal.timeout(90_000),
  });
  const session = await (await checkResponse(response, "Creating a TinyFish Browser session")).json();
  if (!session.session_id || !session.cdp_url) {
    throw new Error("TinyFish created a browser session without its session ID or CDP URL.");
  }
  console.log(JSON.stringify({
    session_id: session.session_id,
    cdp_url: session.cdp_url,
    expires_after_idle_seconds: 300,
  }, null, 2));
  console.error("Treat cdp_url like a password. Connect a CDP client, then close with: node main.mjs close <session-id>");
}

export async function closeBrowserSession(sessionId, apiKey) {
  if (!apiKey) throw new Error("Set TINYFISH_API_KEY before running TinyFish.");
  if (!sessionId) throw new Error("Provide a TinyFish Browser session ID.");

  const response = await fetch(`${BROWSER_API}/${encodeURIComponent(sessionId)}`, {
    method: "DELETE",
    headers: { "X-API-Key": apiKey },
    signal: AbortSignal.timeout(90_000),
  });
  await checkResponse(response, "Closing the TinyFish Browser session");
  console.log("Browser session closed.");
}

function parseEvent(block) {
  const data = block
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n");

  return data ? JSON.parse(data) : null;
}

async function* readEvents(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    buffer += decoder.decode(value, { stream: !done });
    const blocks = buffer.split(/\r?\n\r?\n/);
    buffer = blocks.pop();

    for (const block of blocks) {
      const event = parseEvent(block);
      if (event) yield event;
    }

    if (done) break;
  }

  if (buffer.trim()) {
    const event = parseEvent(buffer);
    if (event) yield event;
  }
}

export async function runAgent(url, task, apiKey) {
  if (!apiKey) throw new Error("Set TINYFISH_API_KEY before running the agent.");
  if (!task.trim()) throw new Error("Provide a task for the agent.");

  const response = await fetch(AGENT_API, {
    method: "POST",
    headers: {
      "X-API-Key": apiKey,
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify({
      url: getTargetUrl(url),
      goal: `${task}\n\nReturn a JSON result with status (success, auth_required, blocked, or incomplete), reason, and answer. Put the useful result in answer.`,
      output_schema: OUTPUT_SCHEMA,
    }),
    signal: AbortSignal.timeout(10 * 60 * 1000),
  });

  if (!response.ok) {
    throw new Error(`TinyFish request failed: HTTP ${response.status} ${await response.text()}`);
  }
  if (!response.body) throw new Error("TinyFish returned an empty event stream.");

  let completed = false;
  for await (const event of readEvents(response.body)) {
    if (event.type === "PROGRESS" && event.purpose) {
      console.error(`Agent: ${event.purpose}`);
    } else if (event.type === "STARTED" && event.run_id) {
      console.error(`Run: ${event.run_id}`);
    } else if (event.type === "STREAMING_URL" && event.streaming_url) {
      console.error(`Live browser: ${event.streaming_url}`);
    } else if (event.type === "COMPLETE") {
      completed = true;
      if (event.status !== "COMPLETED") {
        throw new Error(`TinyFish run ${event.status}: ${event.error ?? "No error details"}`);
      }
      if (!event.result || typeof event.result !== "object") {
        throw new Error("TinyFish completed without a structured result.");
      }

      console.log(JSON.stringify(event.result, null, 2));
      if (event.result.status !== "success") process.exitCode = 1;
    }
  }

  if (!completed) throw new Error("TinyFish event stream ended before the run completed.");
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  const [, , mode, argument, ...taskParts] = process.argv;
  const apiKey = process.env.TINYFISH_API_KEY;
  const task = taskParts.join(" ");
  const actions = {
    fetch: () => runFetch(argument ?? "", apiKey),
    agent: () => runAgent(argument ?? "", task, apiKey),
    browser: () => createBrowserSession(argument ?? "", apiKey),
    close: () => closeBrowserSession(argument, apiKey),
  };
  const action = actions[mode];

  if (!action) {
    console.error(
      'Usage: node main.mjs <fetch URL | agent URL "task" | browser URL | close session-id>',
    );
    process.exitCode = 2;
  } else {
    action().catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
  }
}
