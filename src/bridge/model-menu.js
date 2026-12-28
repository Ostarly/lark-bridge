import { log, errorMessage } from '../log.js';
import { GLOBAL_MODEL_SCOPE, getGlobalModel, getGroupModel, groupModelScope, resolveModelState } from '../sessions.js';

export function createModelMenu({ runtime, store, channel }) {
  function runtimeDefaultModel() {
    return runtime.model || runtime.modelLabel;
  }

  function modelSourceLabel(source) {
    switch (source) {
      case 'session':
        return '当前会话单独设置';
      case 'group':
        return '跟随本群默认';
      case 'global':
        return '跟随全局默认';
      default:
        return '运行时默认';
    }
  }

  function modelChoices(chatId) {
    const list = typeof runtime.listModels === 'function' ? runtime.listModels() : [];
    const out = list.map((item) => ({ model: item.model, label: item.label || item.model }));
    const fallback = getGroupModel(store, chatId) || getGlobalModel(store) || runtimeDefaultModel();
    if (fallback && fallback !== 'default' && !out.some((item) => item.model === fallback)) {
      const defaultLabel = runtimeDefaultModel();
      out.unshift({
        model: fallback,
        label: fallback === defaultLabel ? runtime.modelLabel || fallback : fallback,
      });
    }
    return out;
  }

  function buildGroupModelCard(model) {
    return {
      schema: '2.0',
      header: {
        template: 'green',
        icon: { tag: 'standard_icon', token: 'done_outlined', color: 'green' },
        title: { tag: 'plain_text', content: '✅ 已设为本群默认' },
      },
      config: { streaming_mode: false, summary: { content: `本群默认已设为 ${model}` } },
      body: {
        elements: [
          {
            tag: 'markdown',
            content: `已把 \`${model}\` 设为本群默认模型。\n本群未单独设置过模型的会话和访客会话都会使用它；已经单独设置过模型的会话保持原设置，可在 \`/model\` 里恢复跟随默认。`,
          },
        ],
      },
    };
  }

  function buildGlobalModelCard(model) {
    return {
      schema: '2.0',
      header: {
        template: 'green',
        icon: { tag: 'standard_icon', token: 'done_outlined', color: 'green' },
        title: { tag: 'plain_text', content: '✅ 已设为全局默认' },
      },
      config: { streaming_mode: false, summary: { content: `全局默认已设为 ${model}` } },
      body: {
        elements: [
          {
            tag: 'markdown',
            content: `已把 \`${model}\` 设为全局默认模型。\n未设置本群默认的群、未单独设置模型的会话和访客会话都会使用它；已单独设置过的会话保持原设置。`,
          },
        ],
      },
    };
  }

  function buildModelDoneCard(target, model) {
    if (target === 'group') return buildGroupModelCard(model);
    if (target === 'global') return buildGlobalModelCard(model);
    return {
      schema: '2.0',
      header: {
        template: 'green',
        icon: { tag: 'standard_icon', token: 'done_outlined', color: 'green' },
        title: { tag: 'plain_text', content: '✅ 模型已切换' },
      },
      config: { streaming_mode: false, summary: { content: `已切换到 ${model}` } },
      body: {
        elements: [
          {
            tag: 'markdown',
            content: `已把当前会话模型切换为 \`${model}\`，下一条消息生效。\n需要调整本群默认 / 全局默认或恢复跟随默认时，发送 \`/model\`。`,
          },
        ],
      },
    };
  }

  function buildModelResetCard(target, state) {
    const content =
      target === 'group'
        ? `本群默认已清除，将跟随全局默认：\`${state.globalModel || state.runtimeDefault}\`。`
        : `当前会话已清除单独设置的模型，将使用：\`${state.model}\`（${modelSourceLabel(state.source)}）。`;
    return {
      schema: '2.0',
      header: {
        template: 'green',
        icon: { tag: 'standard_icon', token: 'done_outlined', color: 'green' },
        title: { tag: 'plain_text', content: '✅ 已恢复跟随默认' },
      },
      config: { streaming_mode: false, summary: { content: '已恢复跟随默认' } },
      body: { elements: [{ tag: 'markdown', content }] },
    };
  }

  function buildModelCard({ scope, chatId, isGroup: explicitGroup, view = 'menu', target = 'session' }) {
    const isGroup =
      typeof explicitGroup === 'boolean' ? explicitGroup : Boolean(scope && scope.includes(':'));
    const groupId = chatId || (scope ? scope.split(':')[0] : '');
    const state = resolveModelState(store, {
      scope,
      chatId: groupId,
      isGroup,
      runtimeDefault: runtimeDefaultModel(),
      includeSession: true,
    });
    if (view === 'pick') {
      const targetLabel = target === 'group' ? '本群默认' : target === 'global' ? '全局默认' : '当前会话';
      const hint =
        target === 'group'
          ? '只影响本群未单独设置过模型的会话和访客；不会再顺手覆盖当前话题的单独设置。'
          : target === 'global'
            ? '影响未设置本群默认的群、未单独设置模型的会话和访客。'
            : '只影响当前会话，不影响本群默认或全局默认。';
      const activeModel =
        target === 'group'
          ? state.groupModel || state.globalModel || state.runtimeDefault
          : target === 'global'
            ? state.globalModel || state.runtimeDefault
            : state.model;
      const elements = [
        { tag: 'markdown', content: `选择**${targetLabel}**使用的模型。\n${hint}` },
      ];
      for (const item of modelChoices(groupId)) {
        const active = item.model === activeModel;
        elements.push({
          tag: 'button',
          text: { tag: 'plain_text', content: `${active ? '✓ ' : ''}${item.label}` },
          type: active ? 'primary' : 'default',
          behaviors: [
            {
              type: 'callback',
              value: {
                cmd: 'lark_dsh_model',
                model: item.model,
                target,
                ...(target === 'global' ? {} : { scope }),
              },
            },
          ],
        });
      }
      elements.push({
        tag: 'button',
        text: { tag: 'plain_text', content: '← 返回模型设置' },
        type: 'default',
        behaviors: [
          {
            type: 'callback',
            value: { cmd: 'lark_dsh_model_menu', scope },
          },
        ],
      });
      return {
        schema: '2.0',
        header: {
          template: 'blue',
          icon: { tag: 'standard_icon', token: 'time_outlined', color: 'blue' },
          title: { tag: 'plain_text', content: `🧠 选择${targetLabel}模型` },
        },
        config: { streaming_mode: false, summary: { content: `选择${targetLabel}模型` } },
        body: { elements },
      };
    }
    const summaryLines = [
      `**当前会话模型**：\`${state.model}\`（${modelSourceLabel(state.source)}）`,
      ...(isGroup
        ? [`**本群默认模型**：\`${state.groupModel || '未设置（跟随全局默认）'}\``]
        : []),
      `**全局默认模型**：\`${state.globalModel || state.runtimeDefault}\``,
    ];
    const elements = [
      {
        tag: 'markdown',
        content: `${summaryLines.join('\n')}\n先选择要设置的范围，再选择模型；设置默认不会改动当前话题的单独设置。`,
      },
      {
        tag: 'button',
        text: { tag: 'plain_text', content: '选择当前会话模型' },
        type: 'primary',
        behaviors: [
          {
            type: 'callback',
            value: { cmd: 'lark_dsh_model_pick', target: 'session', scope },
          },
        ],
      },
    ];
    if (isGroup) {
      elements.push({
        tag: 'button',
        text: { tag: 'plain_text', content: '设置本群默认' },
        type: 'default',
        behaviors: [
          {
            type: 'callback',
            value: { cmd: 'lark_dsh_model_pick', target: 'group', scope },
          },
        ],
      });
    }
    elements.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '设置全局默认' },
      type: 'default',
      behaviors: [
        {
          type: 'callback',
          value: { cmd: 'lark_dsh_model_pick', target: 'global', scope },
        },
      ],
    });
    if (state.sessionModel) {
      elements.push({
        tag: 'button',
        text: { tag: 'plain_text', content: '当前会话恢复跟随默认' },
        type: 'default',
        behaviors: [
          {
            type: 'callback',
            value: { cmd: 'lark_dsh_model_reset', target: 'session', scope },
          },
        ],
      });
    }
    if (isGroup && state.groupModel) {
      elements.push({
        tag: 'button',
        text: { tag: 'plain_text', content: '本群恢复跟随全局' },
        type: 'default',
        behaviors: [
          {
            type: 'callback',
            value: { cmd: 'lark_dsh_model_reset', target: 'group', scope },
          },
        ],
      });
    }
    return {
      schema: '2.0',
      header: {
        template: 'blue',
        icon: { tag: 'standard_icon', token: 'time_outlined', color: 'blue' },
        title: { tag: 'plain_text', content: '🧠 模型设置' },
      },
      config: { streaming_mode: false, summary: { content: '模型设置' } },
      body: { elements },
    };
  }

  function handleModelAction(evt, value, ownerId) {
    if (evt.operator?.openId !== ownerId) {
      return { toast: { type: 'error', content: '只有本人可以切换模型' } };
    }
    const scope = String(value.scope || '');
    const matchesChat = scope === evt.chatId || scope.startsWith(`${evt.chatId}:`);
    const modelTarget =
      value.cmd === 'lark_dsh_model'
        ? ['session', 'group', 'global'].includes(value.target)
          ? value.target
          : value.global
            ? 'global'
            : value.group
              ? 'group'
              : 'session'
        : undefined;
    const updateCard = (card) => {
      // 不 await：回调响应必须尽快回给飞书，否则客户端按钮会卡在加载态。
      void channel.updateCard(evt.messageId, card).catch((err) => {
        log.warn('更新模型卡片失败', { error: errorMessage(err) });
      });
    };
    if (value.cmd === 'lark_dsh_model_pick' || value.cmd === 'lark_dsh_model_menu') {
      if (!matchesChat) {
        return { toast: { type: 'error', content: '会话不匹配，请重新发 /model' } };
      }
      const isGroup = scope.includes(':');
      if (value.cmd === 'lark_dsh_model_menu') {
        const card = buildModelCard({ scope, chatId: evt.chatId, isGroup, view: 'menu' });
        updateCard(card);
        return { toast: { type: 'info', content: '模型设置' }, card: { type: 'raw', data: card } };
      }
      const target = ['session', 'group', 'global'].includes(value.target)
        ? value.target
        : 'session';
      const card = buildModelCard({
        scope,
        chatId: evt.chatId,
        isGroup,
        view: 'pick',
        target,
      });
      updateCard(card);
      return { toast: { type: 'info', content: '请选择模型' }, card: { type: 'raw', data: card } };
    }
    if (!(value.cmd === 'lark_dsh_model' && modelTarget === 'global') && !matchesChat) {
      return { toast: { type: 'error', content: '会话不匹配，请重新发 /model' } };
    }
    const isGroupScope = scope.includes(':');
    if (value.cmd === 'lark_dsh_model_reset') {
      if (value.target === 'group') {
        store.patch(groupModelScope(evt.chatId), { model: null });
        log.info('恢复本群默认跟随全局', { chatId: evt.chatId });
        const state = resolveModelState(store, {
          scope,
          chatId: evt.chatId,
          isGroup: isGroupScope,
          runtimeDefault: runtimeDefaultModel(),
        });
        const doneCard = buildModelResetCard('group', state);
        updateCard(doneCard);
        return {
          toast: { type: 'success', content: '本群已恢复跟随全局默认' },
          card: { type: 'raw', data: doneCard },
        };
      }
      store.patch(scope, { model: null });
      log.info('恢复当前会话模型跟随默认', { scope });
      const state = resolveModelState(store, {
        scope,
        chatId: evt.chatId,
        isGroup: isGroupScope,
        runtimeDefault: runtimeDefaultModel(),
      });
      const doneCard = buildModelResetCard('session', state);
      updateCard(doneCard);
      return {
        toast: { type: 'success', content: `已恢复跟随默认：${state.model}` },
        card: { type: 'raw', data: doneCard },
      };
    }
    const model = String(value.model || '');
    const target = modelTarget;
    if (target !== 'global' && !matchesChat) {
      return { toast: { type: 'error', content: '会话不匹配，请重新发 /model' } };
    }
    if (target === 'group' && !scope) {
      return { toast: { type: 'error', content: '缺少会话信息，请重新发 /model' } };
    }
    const choice = modelChoices(evt.chatId).find((item) => item.model === model);
    if (!choice) return { toast: { type: 'error', content: '未知模型' } };
    if (target === 'global') {
      store.patch(GLOBAL_MODEL_SCOPE, { model });
      const doneCard = buildGlobalModelCard(model);
      updateCard(doneCard);
      log.info('切换全局默认模型', { model });
      return {
        toast: { type: 'success', content: `已设为全局默认：${choice.label}` },
        card: { type: 'raw', data: doneCard },
      };
    }
    if (target === 'group') {
      store.patch(groupModelScope(evt.chatId), { model });
      const doneCard = buildGroupModelCard(model);
      updateCard(doneCard);
      log.info('切换本群默认模型', { chatId: evt.chatId, model });
      return {
        toast: { type: 'success', content: `已设为本群默认：${choice.label}` },
        card: { type: 'raw', data: doneCard },
      };
    }
    store.patch(scope, { model });
    const doneCard = buildModelDoneCard('session', model);
    updateCard(doneCard);
    log.info('切换模型', { scope, model });
    return {
      toast: { type: 'success', content: `已切换到 ${choice.label}` },
      card: { type: 'raw', data: doneCard },
    };
  }

  return { runtimeDefaultModel, modelChoices, buildModelCard, handleModelAction };
}
