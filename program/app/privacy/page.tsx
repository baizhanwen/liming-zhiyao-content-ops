import { WorkbenchLink as Link } from "../../components/WorkbenchLink";
import { StandalonePageHeading } from "../../components/StandalonePageHeading";
import { selfHosted } from "../../lib/deployment-mode";

export default function PrivacyPage() {
  return (
    <main className="standalone-page legal-page">
      <StandalonePageHeading title="隐私与数据处理" actions={<Link href="/">返回工作台 →</Link>} />
      <article>
        <p className="section-kicker">产品内数据处理说明 · 客户配置与合同约定优先</p>
        <p>本页说明平台的产品数据流向，不替代交付双方签署的合同、数据处理协议或模型供应商条款。</p>
        <h2>处理的数据</h2>
        <p>平台会处理公司与项目资料、成员账号、客户知识、选题与稿件、审核记录、发布与运营数据，以及用户主动提交的视频、音频和分析产物。</p>
        {selfHosted ? <>
          <h2>服务器存储</h2>
          <p>业务数据库、原片、分析附件和模型缓存保存在工作台服务器上。部分编辑草稿会临时保存在当前浏览器标签页。备份与恢复请联系负责该工作台的运维人员。</p>
        </> : <>
          <h2>本地保存</h2>
          <p>业务数据库、媒体状态和备份保存在客户电脑中。视频分析的本地模型缓存保存在 <code>C:\ProgramData\LimingZhiyao</code>。客户管理员负责设备权限、备份、保留期和删除策略。</p>
        </>}
        <h2>外部模型服务</h2>
        <p>当管理员配置外部模型并主动执行生成或分析时，完成任务所需的提示词、转写片段、知识片段或文稿会发送给所配置的模型供应商。视觉分析还可能发送抽取的视频画面。客户应先确认其数据使用、保留、训练和地域条款。</p>
        <h2>访问、导出与删除</h2>
        <p>公司管理员负责成员授权和数据导入导出。更正、归档、恢复或删除数据前，应核对操作范围并保留必要的审计记录。</p>
        <h2>安全边界</h2>
        <p>密钥与交付凭证不应转发给无关人员。{selfHosted ? "公司管理员负责成员的授权与撤销。平台运维账号单独管理。" : "局域网模式仅应在受信任的内网中使用，并由客户管理员配置 Windows 防火墙、账号权限和设备安全。"}</p>
      </article>
    </main>
  );
}
