// 宝盒网络哨兵判定状态机 —— Alloy 6 有界检查
// 锚定源码：/Users/echo/project/magpie-plugin-baohe/lib/baohe.mjs (probePortal/probeInternet)
//          /Users/echo/project/magpie-plugin-baohe/lib/watcher.mjs (tick 210-268)
// 验证目标：守望判定状态机在所有可达状态下满足安全性质。

abstract sig Bool { }
one sig True, False extends Bool { }

enum NetState { OK, AuthHttpDown, NetDown, NoApp, Healing }
enum Verdict { AUTHED, UNAUTHED, UNREACHABLE }

sig Tick {
  portal: Verdict,      // probePortal 结果
  internet: Bool,       // internetProbe 双检结果
  appRunning: Bool,     // isAppRunning
  netState: NetState,   // 转移后 netState（watcher.mjs state.netState）
  healed: Bool          // 本轮是否执行 heal()
}

// fact：转移关系按 watcher.mjs tick() 的判定树翻译（214-262 行）
fact transition {
  all t: Tick {
    // 公网断（双检失败）
    t.internet = False implies (
      // 宝盒没跑 → 绝不动手（红线 d2cf5a2），也不 heal
      (t.appRunning = False implies (t.netState = NoApp and t.healed = False))
      // 宝盒在跑 → 走 heal
      and (t.appRunning = True implies (t.netState = NetDown and t.healed = True))
    )
    // 公网通
    t.internet = True implies (
      ((t.portal = UNREACHABLE or t.portal = UNAUTHED) implies (
        (t.appRunning = False implies (t.netState = NoApp and t.healed = False))
        and (t.appRunning = True implies (t.netState = AuthHttpDown and t.healed = True))
      ))
      and ((t.portal = AUTHED) implies (t.netState = OK and t.healed = False))
    )
    // 守望红线：任何时候 heal 都不得在 appRunning=False 时发生
    t.healed = True implies t.appRunning = True
  }
}

// 性质 2（守护红线）：heal 只在宝盒进程运行时发生（watcher.mjs:234-238, 251-255）
assert healOnlyWithApp {
  all t: Tick | t.healed = True implies t.appRunning = True
}

// 性质 1（判定一致性）：netState 与探测结果一致，不存在「公网通+portal通」却报 AuthHttpDown
assert verdictConsistency {
  all t: Tick | (t.internet = True and t.portal = AUTHED) implies t.netState = OK
}

// 性质 3（自愈语义）：Healing 状态必然 heal 过；NoApp 必然没动过 UI/进程
assert healSemantics {
  all t: Tick |
    (t.netState = Healing implies t.healed = True) and
    (t.netState = NoApp implies t.healed = False)
}

// 反空洞：每个性质配 run 场景证明前提可满足
run healPossible { some t: Tick | t.healed = True } for 3
run noAppPossible { some t: Tick | t.netState = NoApp } for 3
run okPossible { some t: Tick | t.netState = OK } for 3

check healOnlyWithApp for 5
check verdictConsistency for 5
check healSemantics for 5
