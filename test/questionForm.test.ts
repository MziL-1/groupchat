import { describe, expect, it } from "vitest";
import {
  answerValue,
  formReplyBody,
  questionFormFromEvent,
} from "../src/adapters/questionForm";

const form = {
  id: "frm_2774ad085001oGg3Z2hNUbbVkz",
  sessionID: "ses_d88b542a1ffeiPey93EO7d2Uqr",
  title: "Questions",
  metadata: { kind: "question" },
  fields: [
    {
      key: "q0",
      title: "颜色选择",
      description: "选红色还是蓝色？",
      type: "string",
      options: [
        { value: "红色", label: "红色" },
        { value: "蓝色", label: "蓝色" },
      ],
    },
  ],
};

describe("questionFormFromEvent", () => {
  it("reads a form.created event body", () => {
    expect(questionFormFromEvent({ form })).toEqual({
      id: form.id,
      sessionID: form.sessionID,
      fieldKey: "q0",
      options: ["红色", "蓝色"],
      questions: [{ key: "q0", options: ["红色", "蓝色"] }],
    });
  });

  it("reads a flat Form.Info row from GET /form", () => {
    expect(questionFormFromEvent(form)?.id).toBe(form.id);
  });

  it("ignores non-question forms and malformed payloads", () => {
    expect(questionFormFromEvent({ form: { ...form, metadata: { kind: "auth" } } })).toBeNull();
    expect(questionFormFromEvent({ form: { ...form, id: "msg_x" } })).toBeNull();
    expect(questionFormFromEvent(null)).toBeNull();
    expect(questionFormFromEvent({ form: { ...form, fields: [] } })?.fieldKey).toBe("q0");
  });
});

describe("answerValue / formReplyBody", () => {
  it("maps 1/2 to the exact option value", () => {
    expect(answerValue("2", ["红色", "蓝色"])).toBe("蓝色");
    expect(answerValue(" 1 ", ["红色", "蓝色"])).toBe("红色");
  });

  it("passes labels and free text through", () => {
    expect(answerValue("红色", ["红色", "蓝色"])).toBe("红色");
    expect(answerValue("随便", ["红色", "蓝色"])).toBe("随便");
    expect(answerValue("9", ["红色", "蓝色"])).toBe("9");
  });

  it("builds the reply body keyed by the field key", () => {
    const pending = questionFormFromEvent({ form })!;
    expect(formReplyBody(pending, "2")).toEqual({
      answer: { q0: "蓝色" },
    });
  });
});
