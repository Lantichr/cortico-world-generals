import type { ConfigGroup } from 'cortico/core/types.ts';
import { GENERALS_EVALUATION_DEFAULTS, GENERALS_EVALUATION_LIMITS, type GeneralsEvaluationConfig } from './evaluation-config.ts';

export interface GeneralsConfigSection {
  enabled: boolean;
  serverUrl: string;
  connectTimeoutMs: number;
  snapshotIntervalMs: number;
  viewer: { enabled: boolean; port: number };
  evaluation?: GeneralsEvaluationConfig;
  agent: {
    backend: 'legacy' | 'city-half-1';
    pythonExecutable: string;
    pythonTimeoutMs: number;
    decisionBudgetMs: number;
    maxSearchNodes: number;
    allowTaskReinforcement?: boolean;
    persistTaskTransport?: boolean;
    autonomousWithoutTask?: boolean;
    autonomousWhenBlocked?: boolean;
    blockedAutonomyPercent?: number;
    reportIntervalMs: number;
    minReportIntervalMs?: number;
  };
}

export const GENERALS_SECRET = 'CORTICO_GENERALS_USER_ID';
export const GENERALS_DEFAULTS: GeneralsConfigSection = {
  enabled: false,
  serverUrl: 'wss://botws.generals.io/socket.io/?EIO=4&transport=websocket',
  connectTimeoutMs: 15_000,
  snapshotIntervalMs: 2000,
  viewer: { enabled: true, port: 0 },
  evaluation: { ...GENERALS_EVALUATION_DEFAULTS },
  agent: { backend: 'city-half-1', pythonExecutable: 'python', pythonTimeoutMs: 5000,
    decisionBudgetMs: 50, maxSearchNodes: 4000, allowTaskReinforcement: true, persistTaskTransport: true, autonomousWithoutTask: false,
    autonomousWhenBlocked: false, blockedAutonomyPercent: 100,
    reportIntervalMs: 10_000, minReportIntervalMs: 0 },
};

export const GENERALS_CONFIG_GROUP: ConfigGroup = {
  id: 'world:generals', owner: 'world:generals',
  schema: {
    type: 'object', title: 'Generals',
    properties: {
      'worlds.generals.serverUrl': {
        type: 'string', title: 'WebSocket 地址', 'x-hot': false,
        description: 'Engine.IO 4、Socket.IO 默认命名空间；重启 World 生效。',
      },
      'worlds.generals.connectTimeoutMs': {
        type: 'integer', title: '连接超时', minimum: 100, maximum: 120_000, 'x-hot': false,
      },
      'worlds.generals.snapshotIntervalMs': {
        type: 'integer', title: '地图事件最短间隔', minimum: 0, maximum: 60_000, 'x-hot': false,
        description: '每帧都更新观测工具；待投递的地图事件只保留最新帧。',
      },
      'worlds.generals.viewer.enabled': {
        type: 'boolean', title: '本机对局画面', 'x-hot': false,
        description: '只读显示当前视野、出兵光标和路线；重启 World 生效。',
      },
      'worlds.generals.viewer.port': {
        type: 'integer', title: '画面端口', minimum: 0, maximum: 65535, 'x-hot': false,
        description: '只监听 127.0.0.1；0 自动分配，固定端口便于 OBS 复用地址。',
      },
      'worlds.generals.agent.decisionBudgetMs': {
        type: 'integer', title: 'S1 决策预算（毫秒）', minimum: 1, maximum: 200, 'x-hot': false,
        description: '仅 legacy 后端；搜索达到预算时使用已完成候选或简化策略；重启 World 生效。',
      },
      'worlds.generals.agent.maxSearchNodes': {
        type: 'integer', title: 'S1 搜索节点上限', minimum: 1, maximum: 100_000, 'x-hot': false,
        description: '仅 legacy 后端；city-half-1 使用随版本固定的内部搜索上限。',
      },
      'worlds.generals.agent.backend': {
        type: 'string', enum: ['legacy', 'city-half-1'], title: 'S1 后端', 'x-hot': false,
        description: '默认 city-half-1，使用随包提供的 Harris 策略和 S2 执行层，需要 Python 3.10+；legacy 保留原策略。重启 World 生效。',
      },
      'worlds.generals.agent.pythonExecutable': {
        type: 'string', title: 'Python 可执行文件', 'x-hot': false,
        description: '仅 city-half-1；可填命令名或完整路径，不含命令行参数。无需 pip 依赖。',
      },
      'worlds.generals.agent.pythonTimeoutMs': {
        type: 'integer', minimum: 100, maximum: 60_000, title: 'Python 请求超时（毫秒）', 'x-hot': false,
        description: '包括初始化；超时会停止 S1 并报告错误，不会切换后端。过期帧的结果不会发送。',
      },
      'worlds.generals.agent.allowTaskReinforcement': {
        type: 'boolean', title: '允许任务内补兵', 'x-hot': false,
        description: '仅 city-half-1；攻城、攻将受阻时可从其他格向主力运兵。关闭后保留沿路合兵、明确集结/防守任务和紧急抢占。重启 World 生效。',
      },
      'worlds.generals.agent.persistTaskTransport': {
        type: 'boolean', title: '保持补兵运输至送达', 'x-hot': false,
        description: '仅 city-half-1；优先续行已开始的任务内补兵路线，仍可被紧急抢占或事实变化中断。关闭后每帧重新判断进攻或补兵；不控制明确集结/防守任务。重启 World 生效。',
      },
      'worlds.generals.agent.autonomousWithoutTask': {
        type: 'boolean', title: '无有效任务时由 S1 自主对局', 'x-hot': false,
        description: '仅 city-half-1。开启后，无任务或任务完成、清除、失效时由 S1 自主行动。重启 World 生效。',
      },
      'worlds.generals.agent.autonomousWhenBlocked': {
        type: 'boolean', title: '任务受阻时允许 S1 自主行动', 'x-hot': false,
        description: '仅 city-half-1。任务受阻时保留目标，允许其他部队在原约束内行动。对实战出兵频率和走向影响较大。默认关闭，重启 World 生效。',
      },
      'worlds.generals.agent.blockedAutonomyPercent': {
        type: 'integer', minimum: 0, maximum: 100, title: '受阻时自主尝试比例（%）', 'x-hot': false,
        description: '仅对 city-half-1 的受阻自主开关生效。50% 为每两个可尝试的受阻回合放行一次。任务行动与紧急抢占仍优先。默认 100%，重启 World 生效。',
      },
      'worlds.generals.agent.reportIntervalMs': {
        type: 'integer', title: 'S2 战略报告间隔（毫秒）', minimum: 1000, maximum: 300_000, 'x-hot': false,
        description: '重要状态变化提前报告；待投递报告合并为最新状态。自动模式的完整地图只归档。',
      },
      'worlds.generals.agent.minReportIntervalMs': {
        type: 'integer', title: '重要变化报告最短间隔（毫秒）', minimum: 0, maximum: 300_000, 'x-hot': false,
        description: '限制游戏更新引起的提前报告；控制切换仍立即报告。0 保留原行为。重启 World 生效。',
      },
      ...Object.fromEntries(Object.entries(GENERALS_EVALUATION_LIMITS).map(([key, [minimum, maximum]]) => [
        `worlds.generals.evaluation.${key}`, { type: 'integer', minimum, maximum, 'x-hot': false,
          title: `独立评测 · ${{ requestTimeoutMs: '单请求截止（毫秒）', cycleTimeoutMs: '整轮截止（毫秒）',
            reportIntervalMs: '常规周期间隔（毫秒）', minReportIntervalMs: '事件周期最短间隔（毫秒）',
            maxToolRounds: '每周期最多请求轮数', maxToolCalls: '每周期最多工具调用', maxContextChars: '上下文字符上限' }[key]}`,
          description: '供 eval:timing 的 --world-config 读取；不限制 Persona 主模型。保存后下次评测生效。',
        },
      ])),
    },
  },
};
