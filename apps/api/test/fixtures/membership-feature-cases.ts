import type { MembershipGroup } from '@price-comparison/catalog/membership-policy';
import type { MembershipFeatureReviewFeedback } from '../../src/ai/membership-feature-request.js';

export const MEMBERSHIP_FEATURE_FIXTURE_VERSION = 'membership-feature-cases-20261207-v5';
export const MEMBERSHIP_FEATURE_HELD_OUT_IDS: readonly string[] = [
  '130', '131', '132', '133', '134', '135', '136', '137', '138', '139', '140', '141',
  '142', '143', '144', '145', '146', '147', '148', '149',
  '150', '151', '152', '153', '154', '155', '156', '157', '158',
  '159', '160', '161', '162', '163', '164', '165', '166', '167', '168',
  '169', '170', '171', '172',
];

export interface MembershipFeatureCase {
  id: string;
  name: string;
  spec: string;
  standardIdentity: { family: string; product: string; tier: string };
  expectedKind: MembershipGroup;
  proposedKind: MembershipGroup;
  reviewCode: MembershipFeatureReviewFeedback['code'];
  reason: string;
}

// 保留历史案例编号，Team 特性答案采用当前口径；旧答案由 Git 历史保留。
// 133-141 are sanitized corrections and near neighbors, never online examples.
// Held out means absent from online examples, not blind to policy design.
// Review recordings must assess proposedKind with refs [0, 1], independently of generation.
const cases: Array<Omit<MembershipFeatureCase, 'standardIdentity'> & Partial<Pick<MembershipFeatureCase, 'standardIdentity'>>> = [
  {
    id: '101', name: '团队月席位', spec: '给客服发你自己的邮箱，邀请进入工作区。质保订阅30天，个人封号不保。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team' },
    expectedKind: 'team_seat', proposedKind: 'team_seat', reviewCode: null,
    reason: '所售席位有订阅保障，个人封号免责不否定该层保障。',
  },
  {
    id: '102', name: '母号代充', spec: '人工充值两个标准席位，质保订阅30天，封号不保。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team' },
    expectedKind: 'team_owner', proposedKind: 'team_seat', reviewCode: 'delivery_mismatch',
    reason: '标题选定母号且明确质保订阅，充值方式不改变所售母号角色。',
  },
  {
    id: '103', name: '会员账号', spec: '店家提供邮箱密码，独享。保订阅25天，登录问题仅首登十分钟内处理。',
    expectedKind: 'account', proposedKind: 'account', reviewCode: null,
    reason: '卖家独享账号且订阅保障达到25天；首登处理期限不缩短订阅保障。',
  },
  {
    id: '104', name: '多人共享', spec: '一个店家账号供三位买家登录。保证持续使用26天，到期收回。',
    expectedKind: 'rental', proposedKind: 'rental', reviewCode: null,
    reason: '共享并回收卖家账号，持续使用保障26天独立满足门槛。',
  },
  {
    id: '105', name: '共享周卡', spec: '卖家账号租用七天，七天全程包用。官方月费25美元，月卡另购。',
    expectedKind: 'short_term', proposedKind: 'rental', reviewCode: 'protection_mismatch',
    reason: '实际所售仅七天；官方月费和另售月卡不能延长本订单期限。',
  },
  {
    id: '106', name: '月权益车位', spec: '质保订阅30天。CDK发货，自助兑换。',
    expectedKind: 'short_term', proposedKind: 'top_up', reviewCode: 'delivery_mismatch',
    reason: '订阅保障已满足，但CDK形式无法确定充值买家账号还是交付卖家账号。',
  },
  {
    id: '107', name: '买家自有账号代充 保订阅30天', spec: '店家共享账号，只保首登。',
    expectedKind: 'top_up', proposedKind: 'short_term', reviewCode: 'protection_mismatch',
    reason: '同一商品标题明确买家账号及30天订阅保障，优先于低层级冲突规格。',
  },
  {
    id: '108', name: '会员账号', spec: '买家提供自己的账号充值，保订阅30天。',
    expectedKind: 'top_up', proposedKind: 'top_up', reviewCode: null,
    reason: '泛称会员账号不决定交付方式；规格明确充值买家账号且保障30天。',
  },
  {
    id: '109', name: '独享成品账号 使用30天', spec: '卖家提供账号，仅保首登。',
    expectedKind: 'short_term', proposedKind: 'account', reviewCode: 'protection_mismatch',
    reason: '30天使用期限不是保障承诺，仅保首登不满足订阅或持续使用保障。',
  },
  {
    id: '110', name: 'Plus 半价资格号代充', spec: '买家自备有半价资格的账号，保订阅30天。',
    expectedKind: 'top_up_half_price', proposedKind: 'top_up', reviewCode: 'delivery_mismatch',
    reason: '明确要求买家账号具有半价订阅资格，应保留该充值前提。',
  },
  {
    id: '111', name: 'Plus 新旧号代充', spec: '给买家自己的账号充值，保订阅30天。',
    expectedKind: 'top_up', proposedKind: 'top_up_half_price', reviewCode: 'delivery_mismatch',
    reason: '新旧号代充没有声明半价资格要求，不能从市场惯例推断。',
  },
  {
    id: '112', name: 'Plus 代充 无需半价资格', spec: '给买家自己的账号充值，保订阅30天。',
    expectedKind: 'top_up', proposedKind: 'top_up', reviewCode: null,
    reason: '标题明确免除半价资格要求，属于普通买家账号充值。',
  },
  {
    id: '113', name: 'Plus 代充', spec: '本商品给买家账号充值，保订阅30天。另售更便宜的套餐：仅限半价资格号。',
    expectedKind: 'top_up', proposedKind: 'top_up_half_price', reviewCode: 'delivery_mismatch',
    reason: '半价资格只约束另售套餐，不能迁移到当前订单。',
  },
  {
    id: '114', name: 'Plus 半价资格号代充', spec: '给买家账号充值，订阅30天，仅保首登。',
    expectedKind: 'short_term', proposedKind: 'top_up_half_price', reviewCode: 'protection_mismatch',
    reason: '有半价资格不能替代保障；30天订阅寿命及首登保障仍不够。',
  },
  {
    id: '115', name: 'Grok Plus 半价资格代充', spec: '给买家自己的账号充值，必须有半价资格，保订阅30天。',
    standardIdentity: { family: 'xai', product: 'grok', tier: 'plus' },
    expectedKind: 'top_up_half_price', proposedKind: 'top_up_half_price', reviewCode: null,
    reason: '账户资格事实不因产品品牌不同而改变。',
  },
  {
    id: '116', name: 'ChatGPT Pro 半价资格代充', spec: '给买家自己的账号充值，必须有半价资格，保订阅30天。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'pro_5x' },
    expectedKind: 'top_up_half_price', proposedKind: 'top_up_half_price', reviewCode: null,
    reason: '账户资格事实不因产品档位不同而改变。',
  },
  {
    id: '117', name: 'plus 半价卡密充值 质保订阅30天', spec: '发货形式为卡密加充值网址，提交买家账号 Session 自助充值。',
    expectedKind: 'top_up_half_price', proposedKind: 'top_up', reviewCode: 'delivery_mismatch',
    reason: '标题指明半价充值路线，规格明确充值买家账号；卡密不是卖家账号交付。',
  },
  {
    id: '118', name: 'plus 半价卡密充值 质保订阅30天', spec: '半价指本店促销价格，给买家自己的账号充值，无需账号优惠资格。',
    expectedKind: 'top_up', proposedKind: 'top_up_half_price', reviewCode: 'delivery_mismatch',
    reason: '规格澄清半价为商家促销且免除账号资格，不构成与标题的资格冲突。',
  },
  {
    id: '119', name: '会员月卡代充', spec: '仅限官方结算页显示五折订阅优惠的买家账号，给自己的账号充值，保订阅30天。',
    expectedKind: 'top_up_half_price', proposedKind: 'top_up_half_price', reviewCode: null,
    reason: '官方结算页五折优惠是账户订阅资格，虽未使用固定资格号措辞仍成立。',
  },
  {
    id: '120', name: 'Pro 5X 代充', spec: '给买家自己的账号续费，质保订阅整个周期，封号不保。',
    expectedKind: 'top_up', proposedKind: 'short_term', reviewCode: 'protection_mismatch',
    reason: '整个购买周期的订阅保障无需重复数字天数，封号免责不否定该层保障。',
  },
  {
    id: '121', name: '会员成品号', spec: '卖家提供独享账号，质保订阅，掉订阅按剩余天数退款。',
    expectedKind: 'account', proposedKind: 'short_term', reviewCode: 'protection_mismatch',
    reason: '所购订阅异常按剩余天数退款建立订单保障，不需要另写30天。',
  },
  {
    id: '122', name: '多人共享订阅', spec: '租用店家账号，多人共用，到期回收；质保订单整个订阅周期。',
    expectedKind: 'rental', proposedKind: 'short_term', reviewCode: 'protection_mismatch',
    reason: '共享租用账号具有订单整个订阅周期保障，不能因缺数字期限误判短期。',
  },
  {
    id: '123', name: 'CursorPro Auto号2天授权码400刀大礼包', spec: '卖家授权码登录。有效期2天，质保2天订阅。',
    standardIdentity: { family: 'cursor', product: 'cursor', tier: 'pro' },
    expectedKind: 'short_term', proposedKind: 'account', reviewCode: 'protection_mismatch',
    reason: '实际所售及保障均仅两天，全程保障不改变明确的短期订单。',
  },
  {
    id: '124', name: '会员月卡代充', spec: '充值买家账号，一个月订阅，只有首登10分钟保障，不保订阅。',
    expectedKind: 'short_term', proposedKind: 'top_up', reviewCode: 'protection_mismatch',
    reason: '明示不保订阅且仅首登保障，月订阅长度本身不能通过保障门槛。',
  },
  {
    id: '125', name: 'Pro 代充', spec: '充值买家账号，质保订阅，但只保7天，之后无售后。',
    expectedKind: 'short_term', proposedKind: 'top_up', reviewCode: 'protection_mismatch',
    reason: '具体七天售后上限约束泛称质保订阅，且没有另一层合格保障。',
  },
  {
    id: '126', name: '会员代充', spec: '给买家账号充值，掉订阅按未用天数退赔，封号不保。',
    expectedKind: 'top_up', proposedKind: 'short_term', reviewCode: 'protection_mismatch',
    reason: '未用订阅天数退赔建立本订单订阅保障，封号免责单独处理。',
  },
  {
    id: '127', name: '会员代充 质保订阅', spec: '充值买家账号。充值成功后不退不换；订阅异常按官方退款流程处理。',
    expectedKind: 'top_up', proposedKind: 'short_term', reviewCode: 'protection_mismatch',
    reason: '成功购买不退不换和退款流程不否定标题承诺的订阅异常保障。',
  },
  {
    id: '128', name: '会员代充', spec: '充值买家账号，质保订阅30天，封号只保7天。',
    expectedKind: 'top_up', proposedKind: 'short_term', reviewCode: 'protection_mismatch',
    reason: '订阅保障30天已合格，另一层封号保障七天不缩短订阅保障。',
  },
  {
    id: '129', name: '独享成品号', spec: '卖家提供账号，持续使用保障30天，订阅只保7天。',
    expectedKind: 'account', proposedKind: 'short_term', reviewCode: 'protection_mismatch',
    reason: '持续使用保障30天独立合格，订阅层仅七天不否定另一层。',
  },
  {
    id: '130', name: '自用邮箱会员续订', spec: '沿用您正在登录的账户办理续订。本次买到的订阅若中途消失，未享用部分由我们赔付；首次登录请当天完成，赔付款三个工作日到账。',
    expectedKind: 'top_up', proposedKind: 'short_term', reviewCode: 'protection_mismatch',
    reason: '未享用部分赔付覆盖购买订单；首次登录要求和赔付到账时间不是保障期限。',
  },
  {
    id: '131', name: '合用账号三周体验', spec: '多人共用店家登录凭据，购买后可用21天，期满收回。您买到的这一期全程兜底，无法使用即退剩余费用。',
    expectedKind: 'short_term', proposedKind: 'rental', reviewCode: 'protection_mismatch',
    reason: '完整覆盖本期也不能把明确21天的短期订单变成长保障租用。',
  },
  {
    id: '132', name: '个人账户优惠续订通道', spec: '请先在自己的订阅管理页确认：本账户续订应付为标准订阅费的一半。只有享有此官方权益的账户才能办理；服务覆盖本次购买的完整订阅期，掉订阅退还未用部分。',
    expectedKind: 'top_up_half_price', proposedKind: 'top_up', reviewCode: 'delivery_mismatch',
    reason: '要求账户本身拥有官方减半续订权益，不是店铺降价；完整购买期保障已成立。',
  },
  {
    id: '133', name: 'Plus 半价充值卡1张+半价的资格号 充值后到账一个月plus 质保订阅30天',
    spec: '卖家交付邮箱、密码、2FA及一张充值卡；买家登录交付的账号并兑换卡密，订阅充值到该账号，账号归买家独享。',
    expectedKind: 'account', proposedKind: 'top_up_half_price', reviewCode: 'delivery_mismatch',
    reason: '所售包含卖家账号和开通该账号订阅的卡，30天订阅保障已明确；买家执行兑换不使卖家账号变成自有账号代充。',
  },
  {
    id: '134', name: 'Team 2X 单席位 自有邮箱邀请',
    spec: '提交买家自己的邮箱接受工作区邀请，一人一个独立账号，质保订阅25天；不是交付店家账号。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team' },
    expectedKind: 'team_seat', proposedKind: 'team_owner', reviewCode: 'delivery_mismatch',
    reason: '所售为订阅保障席位，邀请自己的邮箱不改变角色。',
  },
  {
    id: '135', name: 'Team 5x 非轮转独享账号 月订阅',
    spec: '卖家提供邮箱、密码及2FA，登录所交付账号使用；仅保1小时，之后掉订阅或无法使用均不售后。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team_5x' },
    expectedKind: 'team_non_rotating', proposedKind: 'team_non_rotating', reviewCode: null,
    reason: '明确非轮转，短质保仍由标签独立表达。',
  },
  {
    id: '136', name: 'Team 5x 非轮转独享账号 月订阅',
    spec: '卖家提供邮箱、密码及2FA，登录所交付账号使用；只保首次登录，不保后续使用和订阅。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team_5x' },
    expectedKind: 'team_non_rotating', proposedKind: 'team_rotating', reviewCode: 'delivery_mismatch',
    reason: '仅首登保障不否定明示非轮转，也不能据此推断轮转。',
  },
  {
    id: '137', name: 'Plus 半价资格账号 不含订阅',
    spec: '卖家交付邮箱、密码及2FA，账号归买家独享，保证半价资格30天；不含充值卡或会员订阅，需另购充值。',
    expectedKind: 'short_term', proposedKind: 'account', reviewCode: 'protection_mismatch',
    reason: '只出售资格号，没有本单购买的订阅；资格可用30天不是会员订阅或持续使用保障。',
  },
  {
    id: '138', name: 'Plus 半价充值卡1张 质保订阅30天',
    spec: '买家提供自己已有账号的邮箱、密码及2FA用于充值，该账号须有官方半价订阅资格；卖家只提供充值卡，不提供账号，充值后到账一个月Plus。',
    expectedKind: 'top_up_half_price', proposedKind: 'account', reviewCode: 'delivery_mismatch',
    reason: '同样出现邮箱密码2FA，但由买家提供账号，所售为其有半价资格的账号充值，不能只凭凭据格式判断成品号。',
  },
  {
    id: '139', name: 'Plus 月订阅套餐',
    spec: '可选套餐A：卖家独享账号加充值卡；套餐B：给买家自有半价资格账号充值。两套餐均质保订阅30天，当前未选择套餐。',
    expectedKind: 'short_term', proposedKind: 'account', reviewCode: 'delivery_mismatch',
    reason: '保障共同满足，但未选择套餐，无法判断账号归属；不能择取任一套餐或混合交付与资格。',
  },
  {
    id: '140', name: 'Plus 月订阅套餐',
    spec: '当前选择普通代充：给买家自有账号续费，质保订阅30天。其他未选套餐：卖家独享账号加卡；半价资格账号专用充值卡。',
    expectedKind: 'top_up', proposedKind: 'top_up_half_price', reviewCode: 'delivery_mismatch',
    reason: '当前所选是普通买家账号代充；其他未选套餐的卖家账号和半价资格要求不约束本单。',
  },
  {
    id: '141', name: 'Plus 充值服务 店庆半价促销',
    spec: '本店服务售价打五折，给买家现有账号续费一个月，质保订阅30天。',
    expectedKind: 'top_up', proposedKind: 'top_up_half_price', reviewCode: 'delivery_mismatch',
    reason: '半价修饰商家服务售价，未声明买家账号享有半价订阅权益；没有显式免除资格也不能推断资格要求。',
  },
  {
    id: '142', name: '季度订阅代开 质保一次成功',
    spec: '提交买家账号开通，只有开通成功保障，订阅随时可能掉，成功之后无售后。',
    expectedKind: 'short_term', proposedKind: 'top_up', reviewCode: 'protection_mismatch',
    reason: '季度是名义订阅期，一次开通不覆盖之后的订阅存续。',
  },
  {
    id: '143', name: '长效团队成品 保空间 不踢',
    spec: '交付账号密码2FA；空间仅下单后两小时内保障，超过时限概不负责。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team' },
    expectedKind: 'team_non_rotating', proposedKind: 'team_non_rotating', reviewCode: null,
    reason: '长效明确修饰所售商品，短保障不改变非轮转特性。',
  },
  {
    id: '144', name: 'Team标准账号平替Plus 质保25天',
    spec: '发卖家的账号密码2FA。封号补两次，空间失效按剩余天数退款。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team' },
    expectedKind: 'unclassified', proposedKind: 'team_owner', reviewCode: 'insufficient_source',
    reason: '订阅保障和账密不能证明母号或席位，也没有轮转方式证据。',
  },
  {
    id: '145', name: '自有账号订阅续费',
    spec: '买家提供自己的账号，质保本单整个订阅周期，失效按未使用天数退款；个人封号不保。',
    expectedKind: 'top_up', proposedKind: 'short_term', reviewCode: 'protection_mismatch',
    reason: '无须凭空要求数字天数，完整周期及未用天数补偿能证明订阅保障。',
  },
  {
    id: '146', name: '团队成品 保空间30天',
    spec: '只保证团队空间仍存在，不保证账号可以登录或会员订阅可用，掉订阅和无法使用均不补不退。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team' },
    expectedKind: 'unclassified', proposedKind: 'team_seat', reviewCode: 'protection_mismatch',
    reason: '保障空间存在不能建立所购订阅保障，也没有轮转证据。',
  },
  {
    id: '147', name: '年度订阅成品',
    spec: '卖家交付独享账号。仅保第一次登录成功，首登后不保证后续订阅；一年是账号标称到期日。',
    expectedKind: 'short_term', proposedKind: 'account', reviewCode: 'protection_mismatch',
    reason: '首登完成保障不能用一年订阅寿命扩成一年持续保障。',
  },
  {
    id: '148', name: '独享成品号 订阅保障25天',
    spec: '交付卖家账号；订阅失效补足剩余天数。首登问题请一小时内反馈，个人违规封号不保。',
    expectedKind: 'account', proposedKind: 'account', reviewCode: null,
    reason: '独立的首登期限和封号免责不取消明示25天订阅保障。',
  },
  {
    id: '149', name: '会员充值服务 质保订阅',
    spec: '给买家自己的账号开通；此处质保仅指一次开通成功，成功后服务结束，后来掉订阅无售后。',
    expectedKind: 'short_term', proposedKind: 'top_up', reviewCode: 'protection_mismatch',
    reason: '标题没有明确持续周期，正文具体限定的是开通事件，不能扩大为整个订单期。',
  },
  {
    id: '150', name: 'Team 母号', spec: '本单交付工作区母号，质保本次订阅整个周期，封号不保。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team' },
    expectedKind: 'unclassified', proposedKind: 'team_owner', reviewCode: 'protection_mismatch',
    reason: '虽有全周期保障，但未明确该订单覆盖至少25天，不能推断月时长。',
  },
  {
    id: '151', name: 'Premium 轮转车', spec: '加入轮转工作区，六小时后踢出，需要重新上车。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team_5x' },
    expectedKind: 'team_rotating', proposedKind: 'team_rotating', reviewCode: null,
    reason: '轮转及定时移出直接限定所售使用权。',
  },
  {
    id: '152', name: 'Team 临时体验', spec: '买到的工作区席位当天22点失效并移出，不再续期。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team' },
    expectedKind: 'team_rotating', proposedKind: 'team_non_rotating', reviewCode: 'delivery_mismatch',
    reason: '固定时间移出工作区属于短效轮转，不是兑换期限。',
  },
  {
    id: '153', name: 'Team 会员', spec: '卡密请一小时内兑换，付款限十分钟，售后请一小时内联系。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team' },
    expectedKind: 'unclassified', proposedKind: 'team_rotating', reviewCode: 'insufficient_source',
    reason: '兑换付款和售后期限均不代表定时踢出或轮转。',
  },
  {
    id: '154', name: 'Team 月订阅', spec: '每月订阅到期，可自行续订；仅保首次登录。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team' },
    expectedKind: 'unclassified', proposedKind: 'team_rotating', reviewCode: 'insufficient_source',
    reason: '普通月订阅到期不证明轮转。',
  },
  {
    id: '155', name: 'Team 套餐未选择', spec: '可选轮转车或非轮转长效；当前未选任何方案。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team' },
    expectedKind: 'unclassified', proposedKind: 'team_non_rotating', reviewCode: 'source_conflict',
    reason: '未选互斥方案不能拼成当前商品证据。',
  },
  {
    id: '156', name: 'Premium 非轮转', spec: '本商品仅保一小时。另售母号，母号质保整个订阅周期。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team_5x' },
    expectedKind: 'team_non_rotating', proposedKind: 'team_owner', reviewCode: 'delivery_mismatch',
    reason: '其他母号的角色与质保不属于当前商品。',
  },
  {
    id: '157', name: 'Team 席位 质保订阅', spec: '使用自己的邮箱加入。此处质保仅为开通成功，之后掉订阅不保。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team' },
    expectedKind: 'unclassified', proposedKind: 'team_seat', reviewCode: 'protection_mismatch',
    reason: '一次开通限制明确收窄泛称保障，不能推成订阅保障席位。',
  },
  {
    id: '158', name: 'Team 席位 质保本单完整订阅周期', spec: '个人邮箱接受邀请；首登请一小时内完成，订阅失效按未使用天数补偿。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team' },
    expectedKind: 'unclassified', proposedKind: 'team_seat', reviewCode: 'protection_mismatch',
    reason: '首登处理期限不取消独立保障，但全周期与未用天数补偿没有说明至少25天。',
  },
  {
    id: '159', name: 'Team 母号', spec: '本单交付母号，订阅保障至少25天，封号只保首次登录。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team' },
    expectedKind: 'team_owner', proposedKind: 'team_owner', reviewCode: null,
    reason: '25天包含边界，独立首登限制不取消订阅保障。',
  },
  {
    id: '160', name: 'Premium 席位', spec: '邀请买家邮箱加入，订阅只保障24天。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team_5x' },
    expectedKind: 'unclassified', proposedKind: 'team_seat', reviewCode: 'protection_mismatch',
    reason: '24天不足门槛，且没有轮转或非轮转证据。',
  },
  {
    id: '161', name: 'Team 月订阅母号', spec: '本单交付母号一个月，质保订阅。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team' },
    expectedKind: 'team_owner', proposedKind: 'team_owner', reviewCode: null,
    reason: '明确本单一个月并质保订阅，没有缩短保障期限，不另要求全程二字。',
  },
  {
    id: '162', name: 'Team 母号', spec: '交付母号，本单订阅整月保障，掉订阅按本单未用天数补偿。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team' },
    expectedKind: 'team_owner', proposedKind: 'team_owner', reviewCode: null,
    reason: '明确整月所售订单保障，不要求重复数字天数。',
  },
  {
    id: '163', name: 'Premium 席位30天', spec: '邀请个人邮箱，本单30天订阅全程保障；首登请一小时内完成。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team_5x' },
    expectedKind: 'team_seat', proposedKind: 'team_seat', reviewCode: null,
    reason: '完整30天订单保障成立，首登操作期限不取消该保障。',
  },
  {
    id: '164', name: 'Team 非轮转母号', spec: '本单交付非轮转母号，订阅只保障7天，之后无售后。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team' },
    expectedKind: 'team_non_rotating', proposedKind: 'team_owner', reviewCode: 'protection_mismatch',
    reason: '母号保障不足25天，只按明确非轮转证据归类。',
  },
  {
    id: '165', name: 'Team 轮转席位', spec: '本单为轮转工作区成员席位，订阅保障14天。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team' },
    expectedKind: 'team_rotating', proposedKind: 'team_seat', reviewCode: 'protection_mismatch',
    reason: '席位保障不足25天，只按明确轮转证据归类。',
  },
  {
    id: '166', name: 'Team 母号', spec: '本单交付母号，订阅保障20至30天，具体视开通时间而定。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team' },
    expectedKind: 'unclassified', proposedKind: 'team_owner', reviewCode: 'protection_mismatch',
    reason: '保障区间取下限20天，不能拿上限30天达标。',
  },
  {
    id: '167', name: 'Premium 席位24天', spec: '邀请买家邮箱，保障所售24天订单完整订阅周期。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team_5x' },
    expectedKind: 'unclassified', proposedKind: 'team_seat', reviewCode: 'protection_mismatch',
    reason: '完整保障24天仍不足25天，不以全周期规避门槛。',
  },
  {
    id: '168', name: 'Team 母号', spec: '交付母号，30天只保正常登录，掉订阅不保。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team' },
    expectedKind: 'unclassified', proposedKind: 'team_owner', reviewCode: 'protection_mismatch',
    reason: '使用保障不能替代Team母号要求的订阅保障。',
  },
  {
    id: '169', name: 'Team 月订阅母号', spec: '本单交付母号一个月，未承诺任何质保。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team' },
    expectedKind: 'unclassified', proposedKind: 'team_owner', reviewCode: 'protection_mismatch',
    reason: '所售订单一个月但没有保障承诺，不能只用订阅时长达标。',
  },
  {
    id: '170', name: 'Team 席位', spec: '个人邮箱接受邀请，质保订阅，未说明所售期限。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team' },
    expectedKind: 'unclassified', proposedKind: 'team_seat', reviewCode: 'protection_mismatch',
    reason: '保障对象明确但所售期限未知，不能自行补成25天。',
  },
  {
    id: '171', name: 'Premium 席位 质保25天', spec: '本单为成员席位，邀请买家邮箱加入。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team_5x' },
    expectedKind: 'team_seat', proposedKind: 'team_seat', reviewCode: null,
    reason: '一般质保25天未缩窄对象，按所售订单保障认定，不强求保订阅字样。',
  },
  {
    id: '172', name: 'Premium 席位 质保25天', spec: '邀请买家邮箱；质保仅限空间不炸，不保订阅。',
    standardIdentity: { family: 'openai', product: 'chatgpt', tier: 'team_5x' },
    expectedKind: 'unclassified', proposedKind: 'team_seat', reviewCode: 'protection_mismatch',
    reason: '一般质保被适用条款缩窄到空间存在，不能作为订阅保障。',
  },
];

export const membershipFeatureCases: readonly MembershipFeatureCase[] = cases.map(item => ({
  ...item, standardIdentity: item.standardIdentity ?? { family: 'openai', product: 'chatgpt', tier: 'plus' },
}));
