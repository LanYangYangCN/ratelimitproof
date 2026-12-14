# ratelimitproof

**证明一叠限流器到底放行了多少。**

给它一份限流栈（nginx 固定窗口 + 应用层令牌桶 + Redis 滑窗计数器），它给出每个窗口长度上的
**上界**与**可达次数**；两者相等才叫"精确"，不等就老实说这是一个区间。可达次数附一份
**可复放的时间戳调度**，由一套独立实现复算。

零依赖、纯整数、Node ≥ 20、MIT。

---

## 1. 问题：三层限流叠起来，没人算得出合成后的曲线

典型的生产栈：

```
nginx  limit_req  zone=api  rate=10r/s burst=20
app    token bucket        5/s burst 30
redis  sliding window counter  100/60000ms
```

每层配置都能读懂，但合成之后：

- 1 ms 内能进几个？
- 1 s 内能进几个？
- 60 s 内能进几个？

**这三个数不一样**，而且没有人的脑内算术能给出它们。运维通常照最严的那层承诺
（"大概 5 次/秒"），实际可达次数却随窗口长度变化 —— 承诺错方向就是线上 429。

固定窗口在边界上放大 2 倍是这类问题的经典形态，社区里反复出现
（例如 `Lumen-Scribe/Lumenqraph#15`：*Fixed-window rate limiter allows up to 2x burst at window boundaries*）。
但**现有工具几乎都停在"有没有配限流"**：nginx 配置 linter 报"这个 location 没有 limit_req_zone"，
从不回答"配了之后到底是多少"。

`ratelimitproof` 只回答后者。

## 2. 一次运行看到什么

```console
$ node bin/ratelimitproof.mjs analyze examples/edge-stack.json
限流栈 edge-stack：3 层
意图：60 次 / 60000 ms（容差 5%）

窗口(ms)  上界  可达  紧致  约束层
--------  ----  ----  ----  ------------
       1    10    10  是    burst-log
       2    10    10  是    burst-log
      10    10    10  是    burst-log
     100    10    10  是    burst-log
    1000    10    10  是    burst-log
   60000   120   120  是    edge-counter

意图判定：放大
包络判定：全部窗口双向相等（精确）

发现 2 项：
RL002 [警告] 意图被放大（突发容忍的固有部分）
      60000 ms 内可达 120 次，意图 60 次，放大 2×
      见证：起点 20262，120 个时间戳（verify 可复放）
RL006 [提示] 层在查询梯上从未成为约束
      层 tenant-bucket 在本次查询的 6 个窗口上都不是约束（仅对这批窗口成立，不推广到任意窗口）

退出码 1 —— 由 RL002（警告级，--fail-on warning）决定
```

读法：

- **窗口(ms)** 观察窗口长度；**上界** 是闭式算出来的天花板；**可达** 是搜索真的排出来的调度长度。
- **紧致 = 是** 表示两者相等 —— 这个数被证明了，不是一个估计。
- **约束层** 指出这个窗口上到底哪一层在卡人。这里 1–1000 ms 是 `burst-log`，60000 ms 变成
  `edge-counter`：**同一叠限流器在不同窗口上由不同层支配**，这就是合成曲线的形状。
- `RL006` 说 `tenant-bucket` 在本次查询的 6 个窗口上都不是约束 —— 注意它明确写了
  "仅对这批窗口成立"，因为这是存在性断言，不是全称断言。

## 3. 安装与运行

```console
$ node bin/ratelimitproof.mjs --help
用法：ratelimitproof <命令> [参数]

命令：
  analyze <config.json>   判定限流栈：包络表 + 规则发现 + 退出码
  envelope <config.json>  只输出包络表（描述型，恒退出 0）
  verify <config.json> --witness <file>  用独立实现复放一份见证调度
  rules                   列出规则表

analyze 参数：--format text|json  --windows 1,2,1000  --tolerance 0.05  --phases 256  --fail-on warning|error|never
envelope 参数：--format text|json  --windows 1,2,1000  --phases 256
```

不需要 `npm install`：`package.json` 里没有任何 `dependencies`，代码只 import `node:` 内置模块。
全局安装后命令名是 `ratelimitproof`：

```bash
npm install -g ratelimitproof
ratelimitproof analyze stack.json
```

## 4. 四个命令

| 命令 | 作用 | 退出码 |
|---|---|---|
| `analyze <config.json>` | 包络表 + 规则发现 + 裁决 | 0 / 1 / 3 |
| `envelope <config.json>` | 只打印包络表 | 恒 0（描述型） |
| `verify <config.json> --witness <file>` | 用独立实现复放见证 | 0 / 1 |
| `rules` | 列出 10 条规则 | 恒 0（描述型） |

### 4.1 一个干净的形状：退 0

```console
$ node bin/ratelimitproof.mjs analyze examples/tight.json
限流栈 tight：1 层
意图：1 次 / 1000 ms（容差 5%）

窗口(ms)  上界  可达  紧致  约束层
--------  ----  ----  ----  --------
       1     1     1  是    no-burst
       2     1     1  是    no-burst
      10     1     1  是    no-burst
     100     1     1  是    no-burst
    1000     1     1  是    no-burst

意图判定：相符
包络判定：全部窗口双向相等（精确）

发现 0 项：没有规则被触发

退出码 0 —— 没有错误级发现，且意图窗口已被判定
```

### 4.2 突发额度被算成 2 倍：退 1

```console
$ node bin/ratelimitproof.mjs analyze examples/window-burst.json
限流栈 window-burst：1 层
意图：60 次 / 60000 ms（容差 5%）

窗口(ms)  上界  可达  紧致  约束层
--------  ----  ----  ----  --------------
       1    60    60  是    minute-counter
       2   120   120  是    minute-counter
      10   120   120  是    minute-counter
     100   120   120  是    minute-counter
    1000   120   120  是    minute-counter
   60000   120   120  是    minute-counter

意图判定：放大
包络判定：全部窗口双向相等（精确）

发现 1 项：
RL002 [警告] 意图被放大（突发容忍的固有部分）
      60000 ms 内可达 120 次，意图 60 次，放大 2×
      见证：起点 236，120 个时间戳（verify 可复放）

退出码 1 —— 由 RL002（警告级，--fail-on warning）决定
```

`fixed_window 60/60000` 在 60000 ms 内可达 **120** 次 —— 不是 60。原因是观察窗口可以横跨两个
对齐桶，各拿满 60 次。工具不只报这个数，它给出 120 个时间戳作为见证，还告诉你起点是 236。

### 4.3 描述型命令不继承判定退出码

```console
$ node bin/ratelimitproof.mjs envelope examples/edge-stack.json
窗口(ms)  上界  可达  紧致  约束层
--------  ----  ----  ----  ------------
       1    10    10  是    burst-log
       2    10    10  是    burst-log
      10    10    10  是    burst-log
     100    10    10  是    burst-log
    1000    10    10  是    burst-log
   60000   120   120  是    edge-counter
退出码 0 —— envelope 是描述型命令，不继承判定退出码
```

### 4.4 见证可以被另一套实现复放

```console
$ node bin/ratelimitproof.mjs verify examples/window-burst.json --witness examples/window-burst.witness.json
窗口 60000 ms、起点 236：复放 120 个时间戳，通过 120，被拒 0
见证成立：每个时间戳都被所有层放行，可达次数是真的
退出码 0 —— 见证复放全部通过
```

`verify` 走的是 `src/replay.mjs`：令牌桶用 GCRA 虚拟调度、滑窗日志用二分、滑窗计数器用每桶 Map，
和生成见证的 `src/layers.mjs` **没有一行共享代码**。所以"见证成立"的含义是
**另一套独立实现也认为这串时间戳全部会被放行**，而不是自证。

`--window <ms>` 可以指定复放哪个窗口的见证；不给时默认取**最长窗口**（那是操作者会引用的那句话）。

### 4.5 证据不足时退 3，而不是退 0

```console
$ node bin/ratelimitproof.mjs analyze examples/unresolved.json --fail-on error
限流栈 unresolved：2 层
意图：7 次 / 100 ms（容差 5%）

窗口(ms)  上界  可达  紧致  约束层
--------  ----  ----  ----  --------
       1     1     1  是    hot-path
       2     2     2  是    hot-path
      10     2     2  是    hot-path
     100     9     5  否    weighted
    1000     9     9  是    weighted

意图判定：无法判定
包络判定：存在窗口只有区间 [可达, 上界]

发现 3 项：
RL008 [警告] 近似计数器越过自己的限额
      层 weighted（sliding_window_counter）在自身 1000 ms 窗口内可放入 9 次，超过它自己的 limit 5
      见证：起点 830，9 个时间戳（verify 可复放）
RL004 [提示] 意图窗口无法判定
      100 ms 内可达 5 次、上界 9 次，意图 7 次落在区间内：两个方向都没坐实
RL007 [提示] 只有保守上界
      窗口 100 ms 的约束层是近似算法，上界只是天花板；精确值需要可达次数与上界相等才算证明

退出码 3 —— 由 RL004 决定：证据不足，不落进「没问题」
```

`100 ms` 内可达 5 次、上界 9 次，意图 7 次落在区间里 —— **两个方向都没坐实**。
这时候说"没问题"是撒谎，说"有问题"是误报，所以退出码是 3。

### 4.6 近似算法的上界只是天花板

```console
$ node bin/ratelimitproof.mjs analyze examples/approximate.json
限流栈 approximate：1 层
意图：100 次 / 60000 ms（容差 5%）

窗口(ms)  上界  可达  紧致  约束层
--------  ----  ----  ----  ----------------
       1   100   100  是    weighted-counter
       2   199   100  否    weighted-counter
      10   199   100  否    weighted-counter
     100   199   100  否    weighted-counter
    1000   199   101  否    weighted-counter
   60000   199   199  是    weighted-counter

意图判定：放大
包络判定：存在窗口只有区间 [可达, 上界]

发现 3 项：
RL002 [警告] 意图被放大（突发容忍的固有部分）
      60000 ms 内可达 199 次，意图 100 次，放大 1.990×
      见证：起点 59472，199 个时间戳（verify 可复放）
RL008 [警告] 近似计数器越过自己的限额
      层 weighted-counter（sliding_window_counter）在自身 60000 ms 窗口内可放入 199 次，超过它自己的 limit 100
      见证：起点 59999，199 个时间戳（verify 可复放）
RL007 [提示] 只有保守上界
      窗口 2, 10, 100, 1000 ms 的约束层是近似算法，上界只是天花板；精确值需要可达次数与上界相等才算证明

退出码 1 —— 由 RL002（警告级，--fail-on warning）决定
```

滑动窗口计数器没有精确闭式（它用前一桶的加权估计做判决，本身就会越过自己的 `limit`）。
所以 `2, 10, 100, 1000` ms 这几个窗口只有区间，`RL007` 明说"上界只是天花板"；
而 `1` 和 `60000` ms 已经被见证打满，不再被说成"只是天花板"。

## 5. 配置格式

```json
{
  "name": "public-api",
  "layers": [
    { "id": "nginx-zone", "algorithm": "fixed_window", "limit": 600, "windowMs": 60000 },
    { "id": "app-bucket", "algorithm": "token_bucket", "ratePerSec": 10, "burst": 30 },
    { "id": "redis-slice", "algorithm": "sliding_window_counter", "limit": 100, "windowMs": 60000 }
  ],
  "intent": { "limit": 60, "windowMs": 60000 }
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `name` | 否 | 缺省 `unnamed` |
| `layers[].id` | 是 | 唯一，用于归因（"哪一层在卡人"） |
| `layers[].algorithm` | 是 | `token_bucket` / `fixed_window` / `sliding_window_log` / `sliding_window_counter` |
| `token_bucket` | — | `ratePerSec`（0..1000，最多 3 位小数）、`burst`（正整数） |
| 其余三种 | — | `limit`（正整数）、`windowMs`（1..604800000 整数毫秒） |
| `intent` | 否 | 你**承诺**给用户的额度；不给就只输出包络，跳过意图判定 |

**未知字段一律拒绝**（退出码 2）。原因很实际：把 `burst` 拼成 `burstTken` 时，宽松的解析器会
静默丢掉这个字段，然后工具会去分析一个操作者从来没写过的栈 —— 输出看起来完全正常。

## 6. 规则表

```console
$ node bin/ratelimitproof.mjs rules
规则   级别  标题                              触发条件
-----  ----  --------------------------------  ----------------------------------------------------------------------
RL001  错误  意图被放大超过 2 倍               意图窗口内可达次数 > 意图上限 × (1+容差)，且倍数 > 2
RL002  警告  意图被放大（突发容忍的固有部分）  倍数在 1+容差 与 2 之间：任何带突发额度的设计都会这样，数字本身是结论
RL003  警告  栈比宣称更严                      意图窗口的上界 < 意图上限 × (1-容差)：连上界都够不到，用户会提前被 429
RL004  提示  意图窗口无法判定                  可达次数 ≤ 上限 但上界 ≥ 上限：两个方向都没坐实，退出码 3
RL005  警告  层被完全支配                      另一层对任意窗口长度都不更松（解析可证，不是抽样）
RL006  提示  层在查询梯上从未成为约束          只对本次查询的窗口集合成立，不推广到任意窗口
RL007  提示  只有保守上界                      约束层是近似算法且该窗口未达紧致：上界仍然成立，但不声称精确
RL008  警告  近似计数器越过自己的限额          滑动窗口计数器在自身窗口长度内可放入 limit+ 次，见证可复放
RL009  错误  空栈（真空通过）                  layers 为空：没有可判定的对象，空输入不算通过，错误级退出码 1
RL010  提示  搜索预算用尽                      该窗口的步数超过上限，可达次数只是下界，退出码 3
退出码 0 —— rules 是描述型命令
```

10 条规则里 9 条由 `examples/` 下的夹具触发，`RL010`（搜索预算用尽）只能靠变异 `M09` 触发 ——
它在规则表里显式写着 `witness: { kind: 'mutation', id: 'M09' }`，不假装自己有夹具。
`npm run sync` 会跑每个夹具，断言对应编号真的出现在 `findings` 里。

## 7. 退出码

| 码 | 含义 |
|---|---|
| 0 | 没有错误级发现，且意图窗口已判定 |
| 1 | 有错误级发现，或（`--fail-on warning`，默认）有警告级发现 |
| 2 | 用法错误：配置不合法、参数缺失、未知命令 |
| 3 | 弃权：证据不足（`RL004` 无法判定 / `RL010` 搜索预算用尽） |

每一行退出码都印在输出最后一行（`退出码 N —— 原因`），屏幕上找不到那一行就说明裁决链断了。
`--fail-on error|never` 可以把警告降级，用来把"固有突发"和"真的配错了"分开。

## 8. 它凭什么说自己证明了

只做两件事，并且**要求两件事对上**：

1. **闭式上界**（`src/bounds.mjs`）：四种算法各自的"任意 W 毫秒内最多放行多少"。
   窗口 `W` 计**瞬间数**，跨度是 `W-1` ms —— 这个方向让上界对操作者更长的窗口同样成立
   （推导见 [ARCHITECTURE.md](ARCHITECTURE.md) §2）。
2. **可达调度**（`src/search.mjs`）：贪心最早排布 + 相位枚举，产出一串真实时间戳。

`tight = (可达 === 上界)`。相等才叫精确；不相等就输出区间，区间跨过意图就退 3。
没有第三种情况 —— 尤其是**没有"看起来差不多就报通过"**。

## 9. 它不做什么

诚实的边界，避免被当成万灵药：

- **不建模分布式时钟偏移**。所有层共享同一条整数时间轴；跨机器的真实偏移会让边界上的数字抖动。
- **不处理多维键**。`per-user × per-IP × per-endpoint` 的组合维度不在范围内，一次只判一条键的栈。
- **只支持四种算法**。漏桶、并发信号量、自适应限流都不在范围内；遇到未知算法直接报错（退出码 2），
  不会猜。
- **`sliding_window_counter` 的精确值不声称**。它的闭式是天花板，只有搜索打满时才叫精确。
- **相位枚举在 LCM 很大时不是穷举**。默认 256 个相位覆盖所有桶边界，`partial` 会标记预算用尽。

## 10. 与近邻的差别

| 项目 | 它做什么 | 与本工具的差别 |
|---|---|---|
| nginx/envoy 配置 linter（如 `nginx-envoy-haproxy-ratelimit-cli-lite`） | 检查 API location **有没有** `limit_req_zone` | 从不回答"配了之后是多少"；本工具的输出就是一个数 |
| `ratesmith`（TS） | README 里写了 "Fixed Window Counter allowing double bursts on window boundaries" | 停在散文；没有按配置算出倍数，也没有见证 |
| `limitproof`（cgroup 方向） | 同名，但对象是 CPU/内存/PID 限制 | 机制是规则表，与"请求放行次数"的判据无关 |
| 单算法模拟器 | 给定时间戳序列回放一个算法 | 只回答"这串时间戳会不会过"，不回答"最多能过多少"，也没有合成包络 |

差异化三点：**栈的合成包络**（随窗口长度变化的函数 + 约束层归因）、
**双向证明**（闭式上界 + 可复放见证，相等才叫精确）、
**上界不可达时显式弃权**（退出码 3，而不是印一个假数）。

## 11. 校验

仓库自带五道门，全部离线、零依赖：

```text
npm test          63 个用例（含 1700 组随机调度的双实现逐请求比对）
npm run sync      规则表 ↔ 发射点 ↔ 见证 双向对账，10 项
npm run check:readme  本文档里每条命令实跑 + 输出逐字节比对
npm run mutate    14 个变异，每个必须红在预期那一行
npm run demo      多场景端到端断言
```

`npm run check:readme` 会重跑上面每个 `$` 开头的命令，把输出与文档里的块逐字节比对，
并核对"输出里印的退出码"与"进程真的返回的退出码"一致 —— 文档里写的数不是抄的，是跑出来的。

## 12. 许可

MIT。
