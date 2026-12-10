# 地方志多媒体引文校勘台

面向使用合成资料的社区书稿编校。接收逐版签发的条目、文字段落和素材引文，提供排版可用、备用素材可用和待核查等结果。所有输入为本地文件。

## 输入

- 来件清单的 sources 记录唯一 id 和清单目录内相对路径 file。
- 来件使用 UTF-8。条目标签 article 有 id、revision、received 和 publisher。后续版的 previous 填前版从开标签到闭标签的原始字节 SHA-256。结构错误退回对应文件，其它清单文件仍可受理。
- 段落标签 passage 有 id 和 lang，只含文本，支持 amp、lt、gt、quot、apos 五种预定义实体。
- 自闭合 cite 声明 passage、半开文字坐标 from 和 to、首选 media、可选 alternate、可选 audience（public 或 internal，默认 public），以及半开媒体时间 start 和 stop。文字坐标按 Unicode 码点计数。来件原始范围按字节计数。
- 素材目录含 book、ownership 和 media。素材登记 id、languages、duration、received、可选 withdrawn、可用区间 available 及可选 digest（原件整幅的 SHA-256）。窗口允许合并相邻区间。引文需同语种且全程可用。文字声明相互重叠时暂停争议引文，且只在同一 audience 内互相冲突。重复来件与冲突正文分别登记。
- 可选 clearances 登记每处裁切的许可：id、medium、半开媒体范围 start 和 stop、audience（public 或 internal）、签发 granted、可选撤回 withdrawn 与到期 expires。公开许可在时间上互不重叠（同一处裁切可重复登记）。目录出现 clearances 后，公开引文只有在裁切落入当期有效的公开许可时才可刊用；只有 internal 许可的裁切只供馆内查看。目录没有 clearances 时维持原有行为，即素材可读即可用。

## 使用

依赖准备好后执行 npm run build，再用 npm run desk -- --help 查看各命令字段。preview 预览，issue 保存不可覆盖的版面审核档，verify 从同一份清单和目录复算。trace 复核具体来件字节，compare 比较两期的条目，explain 展开来件和选材变化。

desk 列出编辑待办和可用引文。bundle 按实际需用素材的 ID 核对文件和可交付容量。同一份素材只占用一次预算。资产清单 assets 每项含 id、file、字节 length、SHA-256 hash。verify-bundle 以同一签发稿和资产清单重算分发清单。

npm test 执行全部测试。npm run acceptance 取合成来件签发两个期次，复验素材选择及原件。

## 排版与巡展

check-pages 校验纸本打样的 panel 和原档中的文章、版次、引文和所选素材。打样文件版本为 gazette-pages/1，带 book、report 摘要及 proofs，每条含 article、revision、passage、from、to、page、panel、medium、checkedAt。对同一签发稿，冲突页、旧版说明和候选素材调换分别登记。

errata 接收 gazette-errata/1 格式的独立纠误通知和编辑复核。只接受与签发档及确切原文相符的通知，不会重写存档。跨行通知逐处列出受影响引文、其 audience 及是否面向公众；可选的 permissions 登记晚到的许可撤回或补发（id、clearance、action、effective、received），不改写已签发期次。格式字段可在 src/errata.ts 查看。

## 公开交付与内部校样

public-delivery 与 issue-delivery 面向纸版。对同一批准期，公开交付只含获准裁切的位置、来源说明和范围（gazette-delivery/1），不带摘录、未发记录、受限说明、原件摘要，也不带能据以查到其余画面的引用。internal-audit 与 issue-audit 是同一交付的内部校样（gazette-delivery-audit/1），保留完整来件、未发原因（含受限裁切的摘录）、当期公开许可和原件摘要。verify-delivery 复算公开交付；verify-audit 复算内部校样并要求与公开交付的裁切一致，且原件未被替换。delivery-queue 列出未发项及原因，仅供馆内。许可撤回落在其生效时间之后，会使后续期次不再刊用该裁切，但不改写先前已签发的期次。

exhibit 使用已验证的打样和媒体文件规划路线。gazette-exhibit/1 路线计划包含 programme、budget 和 routes。路线包含 id、required、pages 及可选 panels，后者逐项列出 page 和必须实际验证的 panel。先处理必需路线，直到整条路线可办才记占用；已选过的文件不重复收费。issue-exhibit、verify-exhibit 和 compare-exhibits 用于签发、复验和比较路线记录。
