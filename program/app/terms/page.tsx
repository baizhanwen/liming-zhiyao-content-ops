import { WorkbenchLink as Link } from "../../components/WorkbenchLink";
import { StandalonePageHeading } from "../../components/StandalonePageHeading";

export default function TermsPage() {
  return (
    <main className="standalone-page legal-page">
      <StandalonePageHeading title="使用与责任边界" actions={<Link href="/">返回工作台 →</Link>} />
      <article>
        <p className="section-kicker">产品内使用说明 · 商业合同约定优先</p>
        <p>本页说明平台的产品使用边界，不替代交付双方签署的软件授权、服务支持、保密、责任限制和数据处理约定。</p>
        <h2>允许用途</h2>
        <p>用户可在已获授权的公司和企业空间内管理内容、分析自有或有权使用的媒体、协作审核并记录发布与运营数据。</p>
        <h2>禁止用途</h2>
        <p>不得绕过第三方平台的登录、验证码、风控或访问限制；不得处理无权使用的个人信息、商业秘密或受保护内容；不得把 AI 输出作为法律、医疗、财务或最终商业决策的唯一依据。</p>
        <h2>第三方能力</h2>
        <p>模型服务、公开媒体解析和其他第三方能力受其各自条款、可用性和费用约束。客户负责使用自有账号、密钥和合法来源数据；本地软件不承诺外部服务持续可用。</p>
        <h2>套餐与数据保护</h2>
        <p>本地商业版的功能和配额在交付包生成时固定。管理员应定期备份，并在恢复、归档或删除前核对目标范围。</p>
        <h2>输出与人工复核</h2>
        <p>分析和生成结果需要人工复核。用户对最终发布内容、事实准确性、版权、广告合规和客户授权负责。</p>
      </article>
    </main>
  );
}
