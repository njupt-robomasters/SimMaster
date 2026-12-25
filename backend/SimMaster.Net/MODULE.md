# SimMaster.Net

单机及单线权威房主联机会话、UDP/Protobuf 传输与 2027 对局循环。

## 职责边界
- `RoomCombat` 在权威房主端统一驱动裁判引擎，接收位姿/道具/开火/命中/经济行动并发布世界与裁判快照。
- 协议版本与席位车型同步见[网络契约](../../agents/shared/network.md)。房主按成员已安装的车型校验选择，状态快照携带房间默认车型与席位覆盖。
- `ITransport / LanUdpRoomTransport` 负责单线权威房主的 Ch0 位姿、Ch1 数字裁判帧和静止弹、Ch2 可靠无序开火命中、Ch3 可靠有序房管与增量事件。MTU 1100，断线继续本机操控与渲染，客户端 8s / 房主 15s，切网即时重连，明确关闭或踢出后结束会籍，自动化仅绑定回环。
- 局域网发现采用标准 RFC 6762/6763 mDNS/DNS-SD（`_simmaster._udp.local.`）；公网预留六位房号与扩展接口。

## 依赖方向
- 依赖 `SimMaster.Core` 与 `SimMaster.Referee`。
