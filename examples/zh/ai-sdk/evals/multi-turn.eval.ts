import { defineEval } from "niceeval";
import { defineGrade } from "niceeval/expect";
import { includes, jsonMatch, pattern, toolMatch } from "niceeval/expect";

const weatherAnswerQuality = defineGrade({
  rubric: "回答是否给出了北京的具体天气信息，例如温度或天气状况。",
});

// 这条 eval 验证同一个 session 里连续发消息时，agent 能保持会话并在需要时调用工具。
//
// 第一轮是纯文本算术，检查上一轮回复会被 t.main.reply 正确暴露出来。
// 第二轮切到实时天气，检查同一会话里的后续问题仍能触发 get_weather。
export default defineEval({
  description: "测试 agent 在多轮对话中保持会话并按需调用工具的能力",

  async test(t) {
    const first = await t.send("1+1=?");
    await first.succeeded().require();
    t.check(first.reply, includes("2"));

    const second = await t.send("北京今天天气怎么样？");
    t.calledTool(toolMatch("get_weather", { input: jsonMatch({ city: "北京" }) }));
    t.check(second.reply, pattern(/°C|气温|晴|多云|雨|阴/));

    // 「是否调了天气工具」由上面的 t.calledTool 确定性把关；Judge 只读取显式提供的对话材料，
    // 不要求它验证工具使用。
    t.check(
      { city: "北京", question: second.input, answer: second.reply },
      weatherAnswerQuality,
    )
      .gate(0.8);
  },
});
