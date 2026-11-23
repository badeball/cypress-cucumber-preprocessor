import { EventEmitter } from "node:events";
import syncFs, { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import stream from "node:stream";
import { pipeline } from "node:stream/promises";
import { styleText } from "node:util";

import detectCiEnvironment from "@cucumber/ci-environment";
import * as messages from "@cucumber/messages";
import { version as cypressVersion } from "cypress/package.json";
import split from "split";
import { v4 as uuid } from "uuid";

import { ALL_HOOK_FAILURE_EXPR, EACH_HOOK_FAILURE_EXPR } from "./constants";
import {
  ITaskCreateStringAttachment,
  ITaskSpecEnvelopes,
  ITaskSuggestion,
  ITaskTestCaseFinished,
  ITaskTestCaseStarted,
  ITaskTestRunHookFinished,
  ITaskTestRunHookStarted,
  ITaskTestStepFinished,
  ITaskTestStepStarted,
} from "./cypress-task-definitions";
import { assert, assertIsString, ensure } from "./helpers/assertions";
import debug from "./helpers/debug";
import { CypressCucumberError, homepage } from "./helpers/error";
import { getEnv } from "./helpers/expose/node";
import {
  createHtmlStream,
  createJsonFormatter,
  createPrettyFormatter,
  createUsageFormatter,
} from "./helpers/formatters";
import { memoize } from "./helpers/memoize";
import {
  createTimestamp,
  orderMessages,
  removeDuplicatedStepDefinitions,
} from "./helpers/messages";
import { ensureIsAbsolute } from "./helpers/paths";
import { indent } from "./helpers/strings";
import { notNull } from "./helpers/type-guards";
import { resolve as origResolve } from "./preprocessor-configuration";
import { IStepHookParameter } from "./public-member-types";
import { version as packageVersion } from "./version";

const resolve = memoize(origResolve);

interface PrettyDisabled {
  enabled: false;
}

interface PrettyEnabled {
  enabled: true;
  broadcaster: EventEmitter;
  writable: stream.Writable;
}

type PrettyState = PrettyDisabled | PrettyEnabled;

interface StateUninitialized {
  state: "uninitialized";
}

interface StateBeforeRun {
  state: "before-run";
  pretty: PrettyState;
  messages: {
    accumulation: messages.Envelope[];
  };
}

interface StateBeforeSpec {
  state: "before-spec";
  pretty: PrettyState;
  spec: Cypress.Spec;
  messages: {
    accumulation: messages.Envelope[];
  };
}

interface StateReceivedSpecEnvelopes {
  state: "received-envelopes";
  pretty: PrettyState;
  spec: Cypress.Spec;
  messages: {
    accumulation: messages.Envelope[];
    current: messages.Envelope[];
  };
}

interface StateTestStarted {
  state: "test-started";
  pretty: PrettyState;
  spec: Cypress.Spec;
  messages: {
    accumulation: messages.Envelope[];
    current: messages.Envelope[];
  };
  testCaseStartedId: string;
}

interface StateStepStarted {
  state: "step-started";
  pretty: PrettyState;
  spec: Cypress.Spec;
  messages: {
    accumulation: messages.Envelope[];
    current: messages.Envelope[];
  };
  testCaseStartedId: string;
  testStepStartedId: string;
}

interface StateStepFinished {
  state: "step-finished";
  pretty: PrettyState;
  spec: Cypress.Spec;
  messages: {
    accumulation: messages.Envelope[];
    current: messages.Envelope[];
  };
  testCaseStartedId: string;
}

interface StateRunHookStarted {
  state: "run-hook-started";
  pretty: PrettyState;
  spec: Cypress.Spec;
  messages: {
    accumulation: messages.Envelope[];
    current: messages.Envelope[];
  };
  testRunHookStartedId: string;
}

interface StateRunHookFinished {
  state: "run-hook-finished";
  pretty: PrettyState;
  spec: Cypress.Spec;
  messages: {
    accumulation: messages.Envelope[];
    current: messages.Envelope[];
  };
}

interface StateTestFinished {
  state: "test-finished";
  pretty: PrettyState;
  spec: Cypress.Spec;
  messages: {
    accumulation: messages.Envelope[];
    current: messages.Envelope[];
  };
}

interface StateAfterSpec {
  state: "after-spec";
  pretty: PrettyState;
  messages: {
    accumulation: messages.Envelope[];
  };
}

interface StateAfterRun {
  state: "after-run";
  messages: {
    accumulation: messages.Envelope[];
  };
}

interface StateHasReloaded {
  state: "has-reloaded";
  pretty: PrettyState;
  spec: Cypress.Spec;
  messages: {
    accumulation: messages.Envelope[];
    current: messages.Envelope[];
  };
}

interface StateHasReloadedAndReceivedSpecEnvelopes {
  state: "has-reloaded-received-envelopes";
  pretty: PrettyState;
  spec: Cypress.Spec;
  specEnvelopes: messages.Envelope[];
  messages: {
    accumulation: messages.Envelope[];
    current: messages.Envelope[];
  };
}

type State =
  | StateUninitialized
  | StateBeforeRun
  | StateBeforeSpec
  | StateReceivedSpecEnvelopes
  | StateTestStarted
  | StateStepStarted
  | StateRunHookStarted
  | StateRunHookFinished
  | StateStepFinished
  | StateTestFinished
  | StateAfterSpec
  | StateAfterRun
  | StateHasReloaded
  | StateHasReloadedAndReceivedSpecEnvelopes;

let state: State = {
  state: "uninitialized",
};

const isFeature = (spec: Cypress.Spec) => spec.name.endsWith(".feature");

const end = (stream: stream.Writable) =>
  new Promise<void>((resolve) => stream.end(resolve));

const createPrettyStream = () => {
  const line = split(null, null, { trailing: false });

  const indent = new stream.Transform({
    objectMode: true,
    transform(chunk, _, callback) {
      callback(null, chunk.length === 0 ? "" : "  " + chunk);
    },
  });

  const log = new stream.Writable({
    write(chunk, _, callback) {
      console.log(chunk.toString("utf8"));
      callback();
    },
  });

  return stream.compose(line, indent, log);
};

/**
 * Cypress introduced a major breaking change with v15.18.0, where before:spec is no longer
 * fired during reload-behavior. This means that reload-behavior now has to be accounted for
 * in multiple different places.
 */
let isPost_15_18_0_ReloadBehavior: boolean;
const [sMajor, sMinor] = cypressVersion.split(".");
const [major, minor] = [parseInt(sMajor, 10), parseInt(sMinor, 10)];

if (major > 15) {
  isPost_15_18_0_ReloadBehavior = true;
} else if (major === 15) {
  if (minor >= 18) {
    isPost_15_18_0_ReloadBehavior = true;
  } else {
    isPost_15_18_0_ReloadBehavior = false;
  }
} else {
  isPost_15_18_0_ReloadBehavior = false;
}

export class CypressCucumberStateError extends CypressCucumberError {}

const createStateError = (stateHandler: string, currentState: State["state"]) =>
  new CypressCucumberStateError(
    `Unexpected state in ${stateHandler}: ${currentState}. This almost always means that you or some other plugin, are overwriting this plugin's event handlers. For more information & workarounds, see https://github.com/badeball/cypress-cucumber-preprocessor/blob/master/docs/event-handlers.md (if neither workaround work, please report at ${homepage})`,
  );

export async function beforeRunHandler(config: Cypress.PluginConfigOptions) {
  debug("beforeRunHandler()");

  const env = getEnv(config);

  const preprocessor = await resolve(config, env, "/");

  if (!preprocessor.isTrackingState) {
    return;
  }

  switch (state.state) {
    case "uninitialized":
      break;
    default:
      throw createStateError("beforeRunHandler", state.state);
  }

  // Copied from https://github.com/cucumber/cucumber-js/blob/v10.0.1/src/cli/helpers.ts#L104-L122.
  const meta: messages.Envelope = {
    meta: {
      protocolVersion: messages.version,
      implementation: {
        version: packageVersion,
        name: "@badeball/cypress-cucumber-preprocessor",
      },
      cpu: {
        name: os.arch(),
      },
      os: {
        name: os.platform(),
        version: os.release(),
      },
      runtime: {
        name: "node.js",
        version: process.versions.node,
      },
      ci: detectCiEnvironment(process.env),
    },
  };

  const testRunStarted: messages.Envelope = {
    testRunStarted: {
      id: ensure(
        env["testRunStartedId"],
        "Expected to find a testRunStartedId",
      ),
      timestamp: createTimestamp(),
    },
  };

  let pretty: PrettyState;

  if (preprocessor.pretty.enabled) {
    const writable = createPrettyStream();

    const eventBroadcaster = createPrettyFormatter(writable);

    pretty = {
      enabled: true,
      broadcaster: eventBroadcaster,
      writable,
    };
  } else {
    pretty = {
      enabled: false,
    };
  }

  state = {
    state: "before-run",
    pretty,
    messages: {
      accumulation: [meta, testRunStarted],
    },
  };
}

export async function afterRunHandler(
  config: Cypress.PluginConfigOptions,
  results:
    | CypressCommandLine.CypressRunResult
    | CypressCommandLine.CypressFailedRunResult,
) {
  debug("afterRunHandler()");

  const env = getEnv(config);

  const preprocessor = await resolve(config, env, "/");

  if (!preprocessor.isTrackingState) {
    return;
  }

  switch (state.state) {
    case "after-spec": // This is the normal case.
    case "before-run": // This can happen when running only non-feature specs.
      break;
    default:
      throw createStateError("afterRunHandler", state.state);
  }

  if (preprocessor.attachments.addVideos && "runs" in results) {
    const hasVideos = results.runs.some((run) => run.video !== null);

    if (hasVideos) {
      const hookId = uuid();
      const testRunHookStartedId = uuid();
      const testRunStartedId = ensure(
        env["testRunStartedId"],
        "Expected to find a testRunStartedId",
      );

      state.messages.accumulation.push(
        {
          hook: {
            id: hookId,
            type: messages.HookType.AFTER_TEST_RUN,
            name: "cypress-cucumber-preprocessor: Spec videos",
            sourceReference: {
              uri: "cypress-cucumber-preprocessor:internal",
              location: { line: 0 },
            },
          },
        },
        {
          testRunHookStarted: {
            id: testRunHookStartedId,
            hookId,
            testRunStartedId,
            timestamp: createTimestamp(),
          },
        },
      );

      for (const run of results.runs) {
        if (!run.video) {
          continue;
        }

        state.messages.accumulation.push({
          attachment: {
            testRunHookStartedId,
            body: await fs.readFile(run.video, { encoding: "base64" }),
            fileName: path.basename(run.video),
            contentEncoding: messages.AttachmentContentEncoding.BASE64,
            mediaType: "video/mp4",
          },
        });
      }

      state.messages.accumulation.push({
        testRunHookFinished: {
          testRunHookStartedId,
          result: {
            duration: {
              seconds: 0,
              nanos: 0,
            },
            status: messages.TestStepResultStatus.PASSED,
          },
          timestamp: createTimestamp(),
        },
      });
    }
  }

  const testRunFinished: messages.Envelope = {
    testRunFinished: {
      success: "totalFailed" in results ? results.totalFailed === 0 : false,
      timestamp: createTimestamp(),
    } as messages.TestRunFinished,
  };

  if (state.pretty.enabled) {
    state.pretty.broadcaster.emit("envelope", testRunFinished);
    await end(state.pretty.writable);
  }

  state = {
    state: "after-run",
    messages: {
      accumulation: state.messages.accumulation.concat(testRunFinished),
    },
  };

  removeDuplicatedStepDefinitions(state.messages.accumulation);

  if (preprocessor.messages.enabled) {
    const messagesPath = ensureIsAbsolute(
      config.projectRoot,
      preprocessor.messages.output,
    );

    await fs.mkdir(path.dirname(messagesPath), { recursive: true });

    await fs.writeFile(
      messagesPath,
      state.messages.accumulation
        .map((message) => JSON.stringify(message))
        .join("\n") + "\n",
    );
  }

  if (preprocessor.json.enabled) {
    const jsonPath = ensureIsAbsolute(
      config.projectRoot,
      preprocessor.json.output,
    );

    await fs.mkdir(path.dirname(jsonPath), { recursive: true });

    let jsonOutput: string | undefined;

    const eventBroadcaster = createJsonFormatter(
      state.messages.accumulation,
      (chunk) => {
        jsonOutput = chunk;
      },
    );

    try {
      for (const message of state.messages.accumulation) {
        eventBroadcaster.emit("envelope", message);
      }
    } catch (e) {
      const message = (messagesOutput: string) =>
        `JsonFormatter failed with an error shown below. This might be a bug, please report at ${homepage} and make sure to attach the messages report in your ticket (${messagesOutput}).\n`;

      if (preprocessor.messages.enabled) {
        console.warn(
          styleText("yellow", message(preprocessor.messages.output)),
        );
      } else {
        const temporaryMessagesOutput = path.join(
          await fs.mkdtemp(
            path.join(os.tmpdir(), "cypress-cucumber-preprocessor-"),
          ),
          "cucumber-messages.ndjson",
        );

        await fs.writeFile(
          temporaryMessagesOutput,
          state.messages.accumulation
            .map((message) => JSON.stringify(message))
            .join("\n") + "\n",
        );

        console.warn(styleText("yellow", message(temporaryMessagesOutput)));
      }

      throw e;
    }

    assertIsString(
      jsonOutput,
      "Expected JSON formatter to have finished, but it never returned",
    );

    await fs.writeFile(jsonPath, jsonOutput);
  }

  if (preprocessor.html.enabled) {
    const htmlPath = ensureIsAbsolute(
      config.projectRoot,
      preprocessor.html.output,
    );

    await fs.mkdir(path.dirname(htmlPath), { recursive: true });

    const output = syncFs.createWriteStream(htmlPath);

    await pipeline(
      stream.Readable.from(state.messages.accumulation),
      await createHtmlStream(),
      output,
    );
  }

  if (preprocessor.usage.enabled) {
    let usageOutput: string | undefined;

    const eventBroadcaster = createUsageFormatter(
      state.messages.accumulation,
      (chunk) => {
        usageOutput = chunk;
      },
    );

    for (const message of state.messages.accumulation) {
      eventBroadcaster.emit("envelope", message);
    }

    assertIsString(
      usageOutput,
      "Expected usage formatter to have finished, but it never returned",
    );

    if (preprocessor.usage.output === "stdout") {
      console.log(indent(usageOutput, { count: 2 }));
    } else {
      const usagePath = ensureIsAbsolute(
        config.projectRoot,
        preprocessor.usage.output,
      );

      await fs.mkdir(path.dirname(usagePath), { recursive: true });

      await fs.writeFile(usagePath, usageOutput);
    }
  }
}

export async function beforeSpecHandler(
  config: Cypress.PluginConfigOptions,
  spec: Cypress.Spec,
) {
  debug("beforeSpecHandler()");

  if (!isFeature(spec)) {
    return;
  }

  const preprocessor = await resolve(config, getEnv(config), "/");

  if (!preprocessor.isTrackingState) {
    return;
  }

  /**
   * Ideally this would only run when current state is either "before-run" or "after-spec". However,
   * reload-behavior means that this is not necessarily true. Reloading can occur in the following
   * scenarios:
   *
   * - before()
   * - beforeEach()
   * - in a step
   * - afterEach()
   * - after()
   *
   * If it happens in the three latter scenarios, the current / previous test will be re-run by
   * Cypress under a new domain. In these cases, messages associated with the latest test will have
   * to be discarded and a "Reloading.." message will appear *if* pretty output is enabled. If that
   * is the case, then the pretty reporter instance will also have re-instantiated and primed with
   * envelopes associated with the current spec.
   *
   * To make matters worse, it's impossible in this handler to determine of a reload occurs due to
   * a beforeEach hook or an afterEach hook. In the latter case, messages must be discarded. This is
   * however not true for the former case.
   */
  switch (state.state) {
    case "before-run":
    case "after-spec":
      state = {
        state: "before-spec",
        spec,
        pretty: state.pretty,
        messages: state.messages,
      };
      return;
  }

  // This will be the case for reloads occurring in a before(), in which case we do nothing,
  // because "received-envelopes" would anyway be the next natural state.
  if (state.state === "before-spec") {
    return;
  }

  switch (state.state) {
    /**
     * All the mentioned reload-cases are in pre-v15.18.0 plugin behavior.
     */
    case "received-envelopes": // This will be the case for reloading occurring in a beforeEach().
    case "step-started": // This will be the case for reloading occurring in a step.
    case "test-finished": // This will be the case for reloading occurring in any after-ish hook (and possibly beforeEach).
      if (!isPost_15_18_0_ReloadBehavior) {
        if (state.spec.relative === spec.relative) {
          state = {
            state: "has-reloaded",
            spec: spec,
            pretty: state.pretty,
            messages: state.messages,
          };
          return;
        }
      } else {
        throw createStateError("beforeSpecHandler", state.state);
      }
    // eslint-disable-next-line no-fallthrough
    default:
      throw createStateError("beforeSpecHandler", state.state);
  }
}

export async function afterSpecHandler(
  config: Cypress.PluginConfigOptions,
  spec: Cypress.Spec,
  results: CypressCommandLine.RunResult,
) {
  debug("afterSpecHandler()");

  if (!isFeature(spec)) {
    return;
  }

  const preprocessor = await resolve(config, getEnv(config), "/");

  if (!preprocessor.isTrackingState) {
    return;
  }

  /**
   * This pretty much can't happen and the check is merely to satisfy TypeScript in the next block.
   */
  switch (state.state) {
    case "uninitialized":
    case "after-run":
      throw createStateError("afterSpecHandler", state.state);
  }

  const browserCrashExprCol = [
    /We detected that the .+ process just crashed/,
    /We detected that the .+ Renderer process just crashed/,
  ];

  const error = results.error;

  if (error != null && browserCrashExprCol.some((expr) => expr.test(error))) {
    console.log(
      styleText(
        "yellow",
        `\nDue to browser crash, no reports are created for ${spec.relative}.`,
      ),
    );

    state = {
      state: "after-spec",
      pretty: state.pretty,
      messages: {
        accumulation: state.messages.accumulation,
      },
    };

    return;
  }

  /**
   * The "has-reloaded" states below can occur when reload-behavior (pre-v15.18.0)
   * is triggered after all test bodies have completed, typically in an after() /
   * afterEach() hook of the last test. Cypress re-fires before:spec, moving us into
   * a "has-reloaded" state, but since the suite is already done, no test re-runs and
   * after:spec fires directly. In both cases `messages.current` already holds the
   * completed test messages, so the report is generated as usual further below.
   */
  switch (state.state) {
    case "test-finished": // This is the normal case.
    case "run-hook-finished": // In case of AfterAll hooks.
    case "before-spec": // This can happen if a spec doesn't contain any tests.
    case "received-envelopes": // This can happen in case of a failing beforeEach hook.
    case "has-reloaded": // In case of reloading after the last test has finished.
    case "has-reloaded-received-envelopes": // Ditto, with re-hydrated envelopes.
      break;
    default:
      throw createStateError("afterSpecHandler", state.state);
  }

  // `results` is undefined when running via `cypress open`.
  // However, `isTrackingState` is never true in open-mode, thus this should be defined.
  assert(results, "Expected results to be defined");

  const wasRemainingSkipped = results.tests.some((test) => {
    return (
      test.displayError?.match(EACH_HOOK_FAILURE_EXPR) ??
      test.displayError?.match(ALL_HOOK_FAILURE_EXPR)
    );
  });

  if (wasRemainingSkipped) {
    console.log(
      styleText(
        "yellow",
        `  Hook failures can't be represented in any reports (messages / json / html), thus none is created for ${spec.relative}.`,
      ),
    );

    state = {
      state: "after-spec",
      pretty: state.pretty,
      messages: {
        accumulation: state.messages.accumulation,
      },
    };
  } else {
    if (state.state === "before-spec") {
      // IE. the spec didn't contain any tests.
      state = {
        state: "after-spec",
        pretty: state.pretty,
        messages: {
          accumulation: state.messages.accumulation,
        },
      };
    } else {
      // The spec did contain tests.
      state = {
        state: "after-spec",
        pretty: state.pretty,
        messages: {
          accumulation: orderMessages(
            state.messages.accumulation.concat(state.messages.current),
          ),
        },
      };
    }
  }
}

export async function afterScreenshotHandler(
  config: Cypress.PluginConfigOptions,
  details: Cypress.ScreenshotDetails,
) {
  debug("afterScreenshotHandler()");

  const preprocessor = await resolve(config, getEnv(config), "/");

  if (
    !preprocessor.isTrackingState ||
    !preprocessor.attachments.addScreenshots
  ) {
    return details;
  }

  switch (state.state) {
    case "step-started":
      break;
    default:
      return details;
  }

  let buffer;

  try {
    buffer = await fs.readFile(details.path);
  } catch {
    return details;
  }

  const message: messages.Envelope = {
    attachment: {
      testCaseStartedId: state.testCaseStartedId,
      testStepId: state.testStepStartedId,
      body: buffer.toString("base64"),
      mediaType: "image/png",
      contentEncoding:
        "BASE64" as unknown as messages.AttachmentContentEncoding.BASE64,
    },
  };

  state.messages.current.push(message);

  return details;
}

export async function specEnvelopesHandler(
  config: Cypress.PluginConfigOptions,
  data: ITaskSpecEnvelopes,
) {
  debug("specEnvelopesHandler()");

  switch (state.state) {
    case "before-spec":
      break;
    case "has-reloaded":
      state = {
        state: "has-reloaded-received-envelopes",
        spec: state.spec,
        specEnvelopes: data.messages,
        pretty: state.pretty,
        messages: state.messages,
      };

      return true;
    case "step-started": // This will be the case for reloading occurring in a step, assuming post-v15.18.0 plugin behavior.
    case "test-finished": // This will be the case for reloading occurring in after() and afterEach(), assuming post-v15.18.0 plugin behavior.
      if (isPost_15_18_0_ReloadBehavior) {
        state = {
          state: "has-reloaded-received-envelopes",
          spec: state.spec,
          specEnvelopes: data.messages,
          pretty: state.pretty,
          messages: state.messages,
        };
        return true;
      } else {
        throw createStateError("specEnvelopesHandler", state.state);
      }
    case "received-envelopes": // This will be the case for reloading occurring in beforeEach(), assuming post-v15.18.0 plugin behavior.
      if (isPost_15_18_0_ReloadBehavior) {
        break;
      } else {
        throw createStateError("specEnvelopesHandler", state.state);
      }
    default:
      throw createStateError("specEnvelopesHandler", state.state);
  }

  if (state.pretty.enabled) {
    for (const message of data.messages) {
      state.pretty.broadcaster.emit("envelope", message);
    }
  }

  state = {
    state: "received-envelopes",
    spec: state.spec,
    pretty: state.pretty,
    messages: {
      accumulation: state.messages.accumulation,
      current: data.messages,
    },
  };

  return true;
}

export async function testCaseStartedHandler(
  config: Cypress.PluginConfigOptions,
  data: ITaskTestCaseStarted,
) {
  debug("testCaseStartedHandler()");

  switch (state.state) {
    case "received-envelopes":
    case "test-finished":
    case "run-hook-finished":
    case "has-reloaded-received-envelopes":
      break;
    default:
      throw createStateError("testCaseStartedHandler", state.state);
  }

  const iLastTestCaseStarted = state.messages.current.findLastIndex(
    (message) => message.testCaseStarted,
  );

  const lastTestCaseStarted = state.messages.current[iLastTestCaseStarted];

  /**
   * In case of reload during before/beforeEach, this won't be the case.
   */
  if (lastTestCaseStarted?.testCaseStarted!.id === data.id) {
    if (state.pretty.enabled) {
      await end(state.pretty.writable);

      // Reloading occurred
      // - right within a step, or
      // - after a test case
      // .. so we output an extra newline.
      if (
        state.messages.current[state.messages.current.length - 1]
          .testStepStarted != null ||
        state.messages.current[state.messages.current.length - 1]
          .testCaseFinished != null
      ) {
        console.log();
      }

      console.log("  Reloading..");

      const writable = createPrettyStream();

      const broadcaster = createPrettyFormatter(writable);

      /**
       * TestCase envelopes are the last types of envelopes contained in the
       * spec envelopes data package. Thus, the first messages up to and including
       * TestCase envelopes are the ones we need to re-hydrate the broadcaster.
       */
      const iLastTestCase = state.messages.current.findLastIndex(
        (message) => message.testCase,
      );

      const specEnvelopes = state.messages.current.slice(0, iLastTestCase + 1);

      for (const message of specEnvelopes) {
        broadcaster.emit("envelope", message);
      }

      state.pretty = {
        enabled: true,
        writable,
        broadcaster,
      };
    }

    // Discard messages of previous test, which is being re-run.
    state.messages.current = state.messages.current.slice(
      0,
      iLastTestCaseStarted,
    );
  }

  if (state.pretty.enabled) {
    state.pretty.broadcaster.emit("envelope", {
      testCaseStarted: data,
    });
  }

  state = {
    state: "test-started",
    spec: state.spec,
    pretty: state.pretty,
    messages: {
      accumulation: state.messages.accumulation,
      current: state.messages.current.concat({ testCaseStarted: data }),
    },
    testCaseStartedId: data.id,
  };

  return true;
}

export async function testStepStartedHandler(
  config: Cypress.PluginConfigOptions,
  data: ITaskTestStepStarted,
) {
  debug("testStepStartedHandler()");

  switch (state.state) {
    case "test-started":
    case "step-finished":
      break;
    // This state can happen in cases where an error is "rescued".
    case "step-started":
      break;
    default:
      throw createStateError("testStepStartedHandler", state.state);
  }

  if (state.pretty.enabled) {
    state.pretty.broadcaster.emit("envelope", {
      testStepStarted: data,
    });
  }

  state = {
    state: "step-started",
    spec: state.spec,
    pretty: state.pretty,
    messages: {
      accumulation: state.messages.accumulation,
      current: state.messages.current.concat({ testStepStarted: data }),
    },
    testCaseStartedId: state.testCaseStartedId,
    testStepStartedId: data.testStepId,
  };

  return true;
}

export type Attach = (
  data: string | Buffer,
  mediaTypeOrOptions?: string | { mediaType: string; fileName?: string },
) => void;

export type OnAfterStep = (
  options: {
    attach: Attach;
    log: (text: string) => void;
    result: messages.TestStepResult;
  } & IStepHookParameter,
) => Promise<void> | void;

export async function testStepFinishedHandler(
  config: Cypress.PluginConfigOptions,
  options: { onAfterStep?: OnAfterStep },
  testStepFinished: ITaskTestStepFinished,
) {
  debug("testStepFinishedHandler()");

  switch (state.state) {
    case "step-started":
      break;
    default:
      throw createStateError("testStepFinishedHandler", state.state);
  }

  if (state.pretty.enabled) {
    state.pretty.broadcaster.emit("envelope", {
      testStepFinished,
    });
  }

  const { testCaseStartedId, testStepId } = testStepFinished;

  const { testCaseId: pickleId } = ensure(
    state.messages.current
      .map((message) => message.testCaseStarted)
      .filter(notNull)
      .find((testCaseStarted) => testCaseStarted.id === testCaseStartedId),
    "Expected to find a testCaseStarted",
  );

  const testCase = ensure(
    state.messages.current
      .map((message) => message.testCase)
      .filter(notNull)
      .find((testCase) => testCase.id === pickleId),
    "Expected to find a testCase",
  );

  const { pickleStepId, hookId } = ensure(
    testCase.testSteps.find((testStep) => testStep.id === testStepId),
    "Expected to find a testStep",
  );

  if (pickleStepId != null) {
    const pickle = ensure(
      state.messages.current
        .map((message) => message.pickle)
        .filter(notNull)
        .find((pickle) => pickle.id === pickleId),
      "Expected to find a pickle",
    );

    const pickleStep = ensure(
      pickle.steps.find((step) => step.id === pickleStepId),
      "Expected to find a pickleStep",
    );

    const gherkinDocument = ensure(
      state.messages.current
        .map((message) => message.gherkinDocument)
        .filter(notNull)
        .find((gherkinDocument) => gherkinDocument.uri === pickle.uri),
      "Expected to find a gherkinDocument",
    );

    const attachments: ITaskCreateStringAttachment[] = [];

    const attach: Attach = (data, mediaTypeOrOptions) => {
      let options: { mediaType?: string; fileName?: string };

      if (mediaTypeOrOptions == null) {
        options = {};
      } else if (typeof mediaTypeOrOptions === "string") {
        options = { mediaType: mediaTypeOrOptions };
      } else {
        options = mediaTypeOrOptions;
      }

      if (typeof data === "string") {
        const mediaType = options.mediaType ?? "text/plain";

        if (mediaType.startsWith("base64:")) {
          attachments.push({
            data,
            mediaType: mediaType.replace("base64:", ""),
            encoding: messages.AttachmentContentEncoding.BASE64,
          });
        } else {
          attachments.push({
            data,
            mediaType,
            encoding: messages.AttachmentContentEncoding.IDENTITY,
          });
        }
      } else if (data instanceof Buffer) {
        if (typeof options.mediaType !== "string") {
          throw Error("Buffer attachments must specify a media type");
        }

        attachments.push({
          data: data.toString("base64"),
          mediaType: options.mediaType,
          encoding: messages.AttachmentContentEncoding.BASE64,
        });
      } else {
        throw Error("Invalid attachment data: must be a Buffer or string");
      }
    };

    await options.onAfterStep?.({
      result: testStepFinished.testStepResult,
      pickle,
      pickleStep,
      gherkinDocument,
      testCaseStartedId,
      testStepId,
      attach,
      log: (text: string) => attach(text, "text/x.cucumber.log+plain"),
    });

    for (const attachment of attachments) {
      await createStringAttachmentHandler(config, attachment);
    }
  } else {
    assert(hookId != null, "Expected a hookId in absence of pickleStepId");
  }

  state = {
    state: "step-finished",
    spec: state.spec,
    pretty: state.pretty,
    messages: {
      accumulation: state.messages.accumulation,
      current: state.messages.current.concat({ testStepFinished }),
    },
    testCaseStartedId: state.testCaseStartedId,
  };

  return true;
}

export async function testRunHookStartedHandler(
  config: Cypress.PluginConfigOptions,
  data: ITaskTestRunHookStarted,
) {
  debug("testRunHookStartedHandler()");

  switch (state.state) {
    case "received-envelopes": // Case of BeforeAll
    case "has-reloaded-received-envelopes": // Another case of BeforeAll
    case "test-finished": // Case of AfterAll
    case "run-hook-finished": // Case of consequtive run hooks
      break;
    default:
      throw createStateError("testRunHookStartedHandler", state.state);
  }

  state = {
    state: "run-hook-started",
    pretty: state.pretty,
    spec: state.spec,
    messages: {
      current: state.messages.current.concat({
        testRunHookStarted: data,
      }),
      accumulation: state.messages.accumulation,
    },
    testRunHookStartedId: data.id,
  };

  return true;
}

export async function testRunHookFinishedHandler(
  config: Cypress.PluginConfigOptions,
  data: ITaskTestRunHookFinished,
) {
  debug("testRunHookFinishedHandler()");

  switch (state.state) {
    case "run-hook-started":
      break;
    default:
      throw createStateError("testRunHookFinishedHandler", state.state);
  }

  state = {
    state: "run-hook-finished",
    pretty: state.pretty,
    spec: state.spec,
    messages: {
      current: state.messages.current.concat({
        testRunHookFinished: data,
      }),
      accumulation: state.messages.accumulation,
    },
  };

  return true;
}

export async function testCaseFinishedHandler(
  config: Cypress.PluginConfigOptions,
  data: ITaskTestCaseFinished,
) {
  debug("testCaseFinishedHandler()");

  switch (state.state) {
    case "test-started":
    case "step-finished":
      break;
    default:
      throw createStateError("testCaseFinishedHandler", state.state);
  }

  if (state.pretty.enabled) {
    state.pretty.broadcaster.emit("envelope", {
      testCaseFinished: data,
    });
  }

  state = {
    state: "test-finished",
    spec: state.spec,
    pretty: state.pretty,
    messages: {
      accumulation: state.messages.accumulation,
      current: state.messages.current.concat({ testCaseFinished: data }),
    },
  };

  return true;
}

export async function createStringAttachmentHandler(
  config: Cypress.PluginConfigOptions,
  { data, fileName, mediaType, encoding }: ITaskCreateStringAttachment,
) {
  debug("createStringAttachmentHandler()");

  const preprocessor = await resolve(config, getEnv(config), "/");

  if (!preprocessor.isTrackingState) {
    return true;
  }

  switch (state.state) {
    case "step-started":
    case "run-hook-started":
      break;
    default:
      throw createStateError("createStringAttachmentHandler", state.state);
  }

  let idProperties:
    | {
        testRunHookStartedId: string;
      }
    | {
        testCaseStartedId: string;
        testStepId: string;
      };

  if (state.state === "step-started") {
    idProperties = {
      testCaseStartedId: state.testCaseStartedId,
      testStepId: state.testStepStartedId,
    };
  } else {
    idProperties = { testRunHookStartedId: state.testRunHookStartedId };
  }

  const message: messages.Envelope = {
    attachment: {
      ...idProperties,
      body: data,
      fileName,
      mediaType: mediaType,
      contentEncoding: encoding,
      timestamp: createTimestamp(),
    },
  };

  state.messages.current.push(message);

  return true;
}

export async function suggestion(
  config: Cypress.PluginConfigOptions,
  data: ITaskSuggestion,
) {
  debug("suggestion()");

  switch (state.state) {
    case "step-started":
      break;
    default:
      throw createStateError("suggestion", state.state);
  }

  const message: messages.Envelope = {
    suggestion: data,
  };

  state.messages.current.push(message);

  return true;
}
