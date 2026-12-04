// SPDX-License-Identifier: Apache-2.0
import { BACK, FlowCancelledError, type FormUI } from "../form/form-ui.js";

export type TinvestSetupActions = {
  existing(): Promise<{ token?: string; from?: string }>;
  validate(token: string): Promise<void>;
  save(token: string): Promise<void>;
  mark(status: "connected" | "public"): Promise<void>;
  say(text: string): void;
  signal?: AbortSignal | undefined;
};

/** A read-only backend credential stays outside conversation history and model messages. */
export async function tinvestSetupFlow(
  ui: FormUI,
  actions: TinvestSetupActions,
  useExisting = true,
): Promise<"connected" | "public"> {
  const check = async (token: string): Promise<boolean> => {
    actions.signal?.throwIfAborted();
    actions.say("Проверяю доступ к данным T-Invest…");
    try {
      await actions.validate(token);
      if (actions.signal?.aborted) throw new FlowCancelledError();
      return true;
    } catch (error) {
      if (actions.signal?.aborted || error instanceof FlowCancelledError) throw new FlowCancelledError();
      const reason = error instanceof Error ? error.message : "не удалось проверить доступ";
      actions.say(`T-Invest не подключён: ${reason.replaceAll(token, "***").slice(0, 500)}`);
      return false;
    }
  };
  if (useExisting) {
    const { token } = await actions.existing();
    if (token && (await check(token))) {
      await actions.mark("connected");
      return "connected";
    }
  }
  for (;;) {
    const choice = await ui.pick({
      title: "Подключение данных российского рынка",
      subtitle:
        "Токен T-Invest открывает доступ к дополнительным данным, включая дивиденды и расписание. Публичный MOEX доступен без токена.",
      options: [
        {
          id: "connect",
          label: "Подключить T-Invest",
          note: "рекомендуется",
          detail: "Нужен TINKOFF_API_TOKEN только для чтения. Торговля и переводы не используются.",
        },
        {
          id: "public",
          label: "Продолжить с публичными данными MOEX",
          detail: "Котировки и свечи; расписание и другие данные T-Invest будут недоступны.",
        },
      ],
      esc: "close",
    });
    if (choice === BACK) throw new FlowCancelledError();
    if (choice === "public") {
      await actions.mark("public");
      actions.say(
        "Продолжаем с публичными данными MOEX. Подключить T-Invest позже можно через /login или login t-invest.",
      );
      return "public";
    }
    const field = await ui.field({
      title: "Вставьте TINKOFF_API_TOKEN с правами только на чтение",
      kind: "secret",
      hint: "Ввод скрыт. Токен сохраняется только локально, не передаётся модели и не попадает в историю чата.",
    });
    if (field === BACK) continue;
    const token = field.take().trim();
    if (token.length < 24 || token.length > 4096 || /[\r\n]/.test(token)) {
      actions.say("Введите токен одной строкой. Пустой или некорректный токен не сохранён.");
      continue;
    }
    if (!(await check(token))) continue;
    try {
      await actions.save(token);
      await actions.mark("connected");
    } catch (error) {
      const reason = error instanceof Error ? error.message : "ошибка локального хранилища";
      actions.say(`Не удалось сохранить подключение: ${reason.replaceAll(token, "***").slice(0, 500)}`);
      continue;
    }
    actions.say("T-Invest подключён: проверка доступа к данным прошла. Торговые операции выключены.");
    return "connected";
  }
}
