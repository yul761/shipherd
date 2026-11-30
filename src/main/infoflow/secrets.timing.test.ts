import { describe, expect, it, vi } from "vitest";
import { maskSecrets } from "./secrets";
/*
 * 计时（BTL-288）：不卡绝对时间，卡长度翻 8 倍（25KB → 200KB）时耗时的倍数。线性约 8 倍（本机 200 多个输入最多 8.6），
 * 平方级约 64 倍（注释里记的那些在 200KB 下都是几百 ms 到几秒），上限 20 倍，两边各留两三倍余量。以前卡的是 200KB 下 50ms，
 * macOS runner 忽快忽慢，大约每 5 次挂 1 次（50.5、52.5、55.4、63.5、73.5ms），本机同样的输入最慢 12ms。
 * 抖动这样压：小的先不计时跑一遍（正则按输入的字节宽度分别编译，大小两份宽度一样），然后小、大交替各跑一次算一轮，
 * 各取最好的；一轮比下来没到上限就停，到了再跑，最多 5 轮（交替跑：runner 慢下来的那一阵两边一起慢，倍数不受影响）。
 * 小的不足 1ms 按 1ms 算（不然零点几毫秒的抖动就能翻出很大的倍数；这时大的不到 20ms，平方级的远不止）。
 * 这个文件在 vitest.config.mts 里单独一个 project（timing）：排在别的测试全跑完以后、只用一个 worker，不和并行的测试抢 CPU
 * （vitest 5 没有 describe.sequential，同一个文件里的用例本来就是一个接一个跑的；抖动来自别的文件的 worker）。
 * 每条规则各扫一遍整篇这类「常数倍」的变慢，倍数看不出来（计时也拦不住），靠下面数调用次数的用例。
 */
/** 让每条 KEY 规则（YAML 以外）都改一次文本的前缀（复核 f780e9ef 的复现）。 */
const REWRITE_EACH_KEY_RULE =
  "password: \"a b\" token is \"a b\" password: \"abc def\ntoken is 'abc def\npassword=Hunter2xyz token is: x token is Hunter2xyz\n";
/**
 * 同一类前缀，值都以 [R 开头（复核 c067e822 的复现）：裁掉替换前后相同的头时以前会裁进占位符里，候选起点挪不过去，
 * 每条 KEY 规则都整篇重扫（CI 约 75–80ms）。
 */
const REWRITE_BRACKET_VALUES =
  "password: |\n  [Rabc\nname: DB_PASSWORD\nvalue: [Rx\npassword: \"[Ra b\" token is \"[Ra b\" password: \"[Rabc def\ntoken is '[Rabc def\npassword=[RHunter2xyz token is: [Rx token is [RHunter2xyz\n";

describe("maskSecrets stays linear on adversarial input (BTL-272; BTL-288: 8× longer takes under 20× as long)", () => {
  const makeInputs = (n: number): Record<string, string> => ({
    urls: "://a:".repeat(n / 5),
    isSpaces: "token is" + " ".repeat(n) + "x",
    isSpacesColon: "the password is" + " ".repeat(n) + ":",
    docker: "docker login ".repeat(n / 13),
    mysql: "mysql ".repeat(n / 6),
    quoted: 'password: "' + "a".repeat(n),
    quotedMix: ('token="' + "a".repeat(20) + "token='").repeat(n / 40),
    keys: "token=".repeat(n / 6),
    keySpaces: "token" + " ".repeat(n),
    envKey: "A_".repeat(n / 2),
    b64: "aA1".repeat(n / 3),
    hex: "a1".repeat(n / 2) + "g",
    cookies: "Cookie: ".repeat(n / 8),
    dashU: "-u" + " ".repeat(n),
    bareKey: 'key: "'.repeat(n / 6),
    paths: "a/".repeat(n / 2),
    cookieNoSpace: "Cookie:".repeat(n / 7),
    setCookie: "Set-Cookie:a".repeat(n / 12),
    cookieDigits: "Cookie: a1".repeat(n / 10),
    urlWindow: ("://".repeat(300) + " aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW/xY1zA2 ").repeat(n / 940),
    sshpass: "sshpass ".repeat(n / 8),
    mysqlDashP: "mysql" + " -p".repeat(n / 3),
    dockerLogin: "docker login".repeat(n / 12),
    query: "?code=".repeat(n / 6),
    slack: "hooks.slack.com/services/".repeat(n / 25),
    // 第五轮：每个长串前面都要往回走一段的输入（以前 8 次 lastIndexOf × 2048 字）。
    b64Comma: ("aB3dE5fG7hJ9kL1mN3pQ5rS7tU9v/xY1" + ",").repeat(n / 33),
    jsonPaths: '"src/Main/Component12345678/IndexAbc",'.repeat(n / 38),
    urlNoCut: ("://".repeat(80) + "Abcdefghijklmn1/Abcdefghijklmn2/Abcdefghijklmn3,").repeat(n / 288),
    mysqlQuotes: "mysql " + "'a".repeat(n / 2),
    mysqlSemis: "mysql x;".repeat(n / 8),
    mysqlMixedQuotes: "mysql " + "\"'".repeat(n / 2),
    unclosed: 'password: "' + "a ".repeat(n / 2),
    unclosedMix: ('password: "' + "password: '").repeat(n / 22),
    unclosedBt: "token=`".repeat(n / 7),
    queryLong: "?code=" + "a".repeat(n),
    // 第七轮：全角的开引号和闭引号不是同一个字，每个开引号都不能扫到行尾再失败。
    fullWidthOpen: "token:“".repeat(n / 7),
    fullWidthOpenSingle: "密码：‘".repeat(n / 3),
    fullWidthClosedAtEnd: "token:“".repeat(n / 7) + "”",
    fullWidthKey: "key=“".repeat(n / 5),
    fullWidthIs: "token is “".repeat(n / 10),
    fullWidthTable: "|password|“".repeat(n / 11),
    fullWidthEnv: "A_KEY“:‘".repeat(n / 8),
    cornerOpen: "密码：「".repeat(n / 4),
    cornerOpenDouble: "token=『".repeat(n / 7),
    unclosedEscapes: 'password: "' + '\\"'.repeat(n / 2),
    unclosedSingleEscapes: "password: '" + "\\'".repeat(n / 2),
    apostrophes: "password: " + "a'".repeat(n / 2),
    italicKeys: "*password*".repeat(n / 10),
    mysqlConcat: "mysql -p" + "'a'b".repeat(n / 4),
    mysqlOpenWalk: ("mysql's -p'a;" + "b'c".repeat(20)).repeat(n / 73),
    tableRows: "| user | password |\n|---|---|\n" + "| a | b |\n".repeat(n / 10),
    tablePipes: "|".repeat(n),
    tableRules: "|---|\n".repeat(n / 6),
    tableEscapes: "| password |\n|---|\n" + "\\|".repeat(n / 2),
    // 第八轮：表头有很多密钥列、下面很多短行（以前每行都把所有列走一遍，200KB 约 500ms）。
    tableWideHeader: "|key".repeat(n / 5) + "\n|-\n" + "|\n".repeat(n / 20),
    tableHeaderEveryRow: ("|password".repeat(500) + "\n|-\n").repeat(n / 4503),
    quotesInValue: "password: a" + "'!".repeat(n / 2),
    pEscapes: "mysql -p" + "\\ ".repeat(n / 2),
    tableLongHeader: "| " + "a_".repeat(n / 2) + " |\n|---|\n| x |",
    mysqlRuleRows: "| password |\n" + "+-+\n| a |\n".repeat(n / 10),
    crTable: "| password |\r|-|\r" + "| a |\r".repeat(n / 6),
    emptyQuotes: "password: " + '""'.repeat(n / 2),
    // 第九轮：一行很长的 +----…----| 跟在表格行下面（以前 MYSQL_RULE 的 [+:-]*-[+:-]* 平方级回溯，200KB 41s）。
    // 末尾不加「中」也要跑：加了它这行就不是分隔行，碰不到那条正则。
    longMysqlRule: "| a |\n|-|\n| x |\n+" + "-".repeat(n) + "|\n",
    // 表头格子到 128 字为止：很多个 126 字的格子，每格都要试一遍（HEADER_KEY 在格子里是平方级的，限长才线性）。
    // 超过 128 字的格子不当表头：限长放宽到一千字以上，这个输入就是平方级。
    headerCellsOverCap: "| a |\n|-|\n" + ("|" + "a_".repeat(500)).repeat(n / 1001) + "\n|-|\n",
    headerCellsAtCap: "| a |\n|-|\n" + ("|" + "a_".repeat(63) + "\n|-|\n").repeat(n / 132),
    // 第九轮建议：前面没有开引号的值里，引号后面跟着 ) ] } > 的要往后看；闭引号后面接着打；驼峰表头；grid 表格的 +===+；* 后面的 hex。
    bareQuoteBrackets: "password: a" + "')".repeat(n / 2),
    bareLongBrackets: "password: a'" + ")".repeat(n),
    bareManyKeys: ("password: a'" + ")".repeat(50) + " ").repeat(n / 63),
    tailQuotes: "password: 'a'" + '"'.repeat(n),
    tailApostrophes: "password: 'a'" + "x'".repeat(n / 2),
    tailMany: "password: 'a'\"".repeat(n / 14),
    camelHeader: ("|" + "aB".repeat(60)).repeat(n / 121) + "\n|-|\n| x |",
    gridRules: "| password |\n" + "+=+\n".repeat(n / 4),
    starHex: "*a1".repeat(n / 3),
    // 第十轮：很宽的表头（几万个密钥列）下面很多短的键名行、每行下面跟着分隔行：以前每行都把整个列表重建再排序，200KB 约 8s。
    wideHeaderMerge: "|key".repeat(n / 8) + "\n|-\n" + "|key\n|-\n".repeat(n / 16),
    wideHeaderMergeOdd: "|key|x".repeat(n / 12) + "\n|-\n" + "|x|key\n|-\n".repeat(n / 22),
    // 每行多一格、下面都跟着分隔行：每行的每一格都要当表头试一遍（空格子要跳过，不然约 30ms）。
    growingRows: Array.from({ length: Math.round(Math.sqrt(2 * n)) }, (_, k) => "|".repeat(k + 1) + "key\n|-\n").join(""),
    shortCellsEveryRow: ("|a".repeat(300) + "\n|-\n").repeat(n / 604),
    // 第十轮建议：键名带数字编号、全大写 / 全小写连写的表头、pass word、闭引号后的反引号和全角引号、「is」后面的空引号、
    // 空引号后面没有开引号的值、\ 续行的命令。
    keyDigits: "password" + "1".repeat(n),
    keyDigitsMany: "password1".repeat(n / 9),
    envDigits: "A_KEY_" + "1".repeat(n),
    envDigitsMany: "A_KEY_1".repeat(n / 7),
    keyNumbered: "key" + "1".repeat(n) + "=",
    tableDigits: "| token" + "1".repeat(n) + " | ",
    runHeader: ("|" + "dbx".repeat(42) + "\n|-|\n").repeat(n / 132),
    runHeaderUpper: ("|" + "DBPASS".repeat(21)).repeat(n / 127) + "\n|-|\n| x |",
    passWordHeader: "|pass word".repeat(n / 10) + "\n|-|\n| x |",
    passHeaderRun: ("|" + "pass_".repeat(25) + "\n|-|\n").repeat(n / 130),
    tailBackticks: "password: 'a'" + "`".repeat(n),
    tailFwOpen: "password: 'a'" + "“".repeat(n / 2) + "‘".repeat(n / 2),
    tailFwPairs: "password: 'a'" + "「x」".repeat(n / 3),
    tailManyFw: "password: 'a'『".repeat(n / 14),
    isEmptyPairs: 'the password is "" '.repeat(n / 19),
    isEmptySpaces: 'the password is ""' + " ".repeat(n) + "x",
    isColonEmpty: 'password is: ""'.repeat(n / 15),
    bareAfterPair: "password: ''a')".repeat(n / 15),
    bareAfterPairRun: "password: ''a" + "')".repeat(n / 2),
    pairRun: "password: " + "'".repeat(n),
    cmdContinued: "mysql " + "\\\n".repeat(n / 2),
    cmdContinuedMany: "mysql -pa \\\n".repeat(n / 12),
    cmdContinuedCrlf: "mysql -p" + "\\\r\n".repeat(n / 3),
    // 复核 fed50a04：Authorization 的任意 scheme、续行、引号里带空格的命令行值、pass / pin、驼峰键名、k8s env、YAML 块标量、
    // gh secret set / openssl / ssh-keygen / aws configure set / htpasswd、--password-stdin。
    authz: "Authorization: ".repeat(n / 15),
    authzScheme: "Authorization: a ".repeat(n / 17),
    authzQuoted: "Authorization=\"".repeat(n / 15),
    contKey: "password=\\\n".repeat(n / 11),
    contCli: " --token=\\\n".repeat(n / 11),
    contUser: " -u a:\\\n".repeat(n / 8),
    cliUserDq: ' -u "'.repeat(n / 5),
    cliUserSq: " -u '".repeat(n / 5),
    cliUserDqNoColon: ' -u "' + "a".repeat(n),
    cliSecretDq: ' --password "'.repeat(n / 13),
    cliSecretSq: " --token '".repeat(n / 10),
    passKeys: "pass: ".repeat(n / 6),
    pinKeys: '"pin": "'.repeat(n / 8),
    camelKeys: "passwordHash".repeat(n / 12),
    camelDigits: "token" + "1a".repeat(n / 2),
    k8sNames: "- name: DB_PASSWORD\n  value: ".repeat(n / 30),
    k8sPlainNames: "name: a\nvalue: ".repeat(n / 16),
    k8sLongName: "name: " + "a".repeat(n),
    yamlBlocks: "password: |\n ".repeat(n / 14),
    yamlBlockLines: "password: |\n" + "  a\n".repeat(n / 4),
    yamlBlockDedent: "password: |\n" + "  a\n a\n".repeat(n / 7),
    ghSecret: "gh secret set ".repeat(n / 14),
    ghSecretBody: "gh secret set x -b".repeat(n / 18),
    openssl: "openssl -k ".repeat(n / 11),
    opensslPassin: "openssl -passin pass:".repeat(n / 21),
    sshKeygen: "ssh-keygen -N ".repeat(n / 14),
    awsSet: "aws configure set ".repeat(n / 18),
    awsKeyWord: "aws configure set " + "key".repeat(n / 3),
    awsLongWord: "aws configure set " + "a".repeat(n),
    htpasswd: "htpasswd -b ".repeat(n / 12),
    htpasswdWords: "htpasswd -b" + " a".repeat(n / 2),
    htpasswdFlags: "htpasswd -b" + " -a".repeat(n / 3),
    stdinMany: "--password-stdin ".repeat(n / 17),
    stdinSpaces: "--password-stdin" + " ".repeat(n) + "<<<",
    echoMany: "echo a ".repeat(n / 7),
    echoPipes: "echo a | ".repeat(n / 9),
    // 复核 9fe253ff：htpasswd 以前是平方级（-b 后面很多个 -b、一个很长的选项词，200KB 要十几秒），YAML 嵌套块、全角冒号的 Cookie、
    // here-string 的引号值、键名后面接 _ 的长串。
    htpasswdDashB: "htpasswd -b" + " -b".repeat(n / 3),
    htpasswdLongFlag: "htpasswd -" + "b".repeat(n),
    htpasswdAb: "htpasswd -" + "ab".repeat(n / 2),
    htpasswdAbWords: "htpasswd -b" + " ab".repeat(n / 3),
    htpasswdCost: "htpasswd -b" + " -C 1".repeat(n / 5),
    htpasswdMany: "htpasswd -b f u p ".repeat(n / 18),
    htpasswdRedirect: "htpasswd -b f u p" + " >".repeat(n / 2),
    yamlNested: "  password: |\n    a\n".repeat(n / 20),
    yamlSpaces: "password: |\n" + " ".repeat(n),
    yamlBlank: "password: |\n  a" + "\n".repeat(n),
    cookieFullwidth: "Cookie：".repeat(n / 7),
    cookieFullwidthDigits: "Cookie： a1".repeat(n / 10),
    stdinDq: '--password-stdin <<< "'.repeat(n / 22),
    stdinSq: "--password-stdin <<< '".repeat(n / 22),
    tokensUnderscore: "tokens_".repeat(n / 7),
    passwordUnderscore: "password_".repeat(n / 9),
    tokenUnderscore: "token_".repeat(n / 6),
    // 复核 20531347：别的键名连着 _ 重复（credentials? 以前多一层可选，26ms）。
    credentialsUnderscore: "credentials_".repeat(n / 12),
    pwdsUnderscore: "pwds_".repeat(n / 5),
    clientSecretsUnderscore: "client_secrets_".repeat(n / 15),
    // MF1：块标量开头的空行。
    yamlBlankLead: "password: |\n" + " \n".repeat(n / 2),
    yamlBlankLeadMany: "password: |\n\n".repeat(n / 13),
    stdinDollar: "--password-stdin <<< $'".repeat(n / 23),
    circledDigits: "①mysql -p".repeat(n / 9),
    // 复核 cf12cf39 必修 2：一个留着的数字后面接一整段长串（换了的读法是一个 200KB 的词）、每段都被别的规则打掉一截。
    gluedLongWord: "x₁" + "aA1".repeat(n / 3),
    gluedLongHex: "TOKEN₁" + "a1".repeat(n / 2),
    gluedSplitWords: ("x₁" + "aA1".repeat(10) + "ghp_" + "a".repeat(36)).repeat(n / 72),
    // 复核 f780e9ef：前面一小段让每条 KEY 规则都改一次文本，共用扫描以前每次都整篇重扫（CI 约 60–70ms）；后面接各种键名连写。
    rewritesThenPwds1: REWRITE_EACH_KEY_RULE + "pwds_1".repeat(n / 6),
    rewritesThenPwdsPwd: REWRITE_EACH_KEY_RULE + "pwds_pwd=,".repeat(n / 10),
    rewritesThenTokens: REWRITE_EACH_KEY_RULE + "tokens_tokens_=,".repeat(n / 16),
    rewritesThenZh: REWRITE_EACH_KEY_RULE + "密码是，".repeat(n / 4),
    // 同一个前缀接大写的 PWDS_（ENV_KEY 从一个词头扫到底再一路退回来，CI 约 55ms）。
    rewritesThenEnvPwds: REWRITE_EACH_KEY_RULE + "PWDS_".repeat(n / 5),
    envPwds: "PWDS_".repeat(n / 5),
    // 复核 c067e822：值以 [R 开头的前缀。
    bracketsThenPwds1: REWRITE_BRACKET_VALUES + "pwds_1".repeat(n / 6),
    bracketsThenTokens1: REWRITE_BRACKET_VALUES + "tokens_1".repeat(n / 8),
    bracketsThenEnvPwds: REWRITE_BRACKET_VALUES + "PWDS_".repeat(n / 5),
    bracketsThenPwdsPwd: REWRITE_BRACKET_VALUES + "pwds_pwd=,".repeat(n / 10),
    // MF2：兼容数字一串一串的（每串都往后看一眼是不是紧跟字母数字）。
    compatDigitRuns: "x²mysql ₁₂ ".repeat(n / 11),
    // 复核 c067e822 必修 2：每串兼容数字后面都紧跟字母，都要往回看前面是不是键名。
    compatDigitsAfterWords: "authentication_stringsx₁\u200b₂y ".repeat(n / 30),
    // 复核 adf2412e 必修 A：周期很短的兼容数字（每两三个字就一串，每串都要判换完是不是键；以前往回看 40 个字加正则，CI 上 60–370ms）。
    ...Object.fromEntries(
      [
        "A₁", "Ａ₁", "₁a", "₁ａ", "a₁", "₁_", "_₁", "x²y ", "₁a=", "ｐ₁",
        // 前面是键名的（字典树走到词尾、还要看后面）、后面是分隔符的（真的换、真的打码）。
        "pwd₁a", "token₁a", "A_KEY₁x", "ｐｗｄ₁ａ", "pwd₁a     ", "pwd₁a=", "ｔｏｋｅｎ₁ａ＝",
        // 后缀里的数字、ENV 式整段的键。
        "tokenmonkey₁x=", "token" + "₁a".repeat(8) + "=", "₁a".repeat(8) + "=", "MY₁_TOKEN=", "key₁=",
        // 键后面的空白不设上限：每串后面一段长空白、一段零宽字符。
        "pwd₁_" + " ".repeat(40), "token₁_" + "\u200b".repeat(40) + " ",
        // 往回看也不设上限：键名中间夹一大片零宽字符、很长的编号、后缀前面一长串字母。
        "tok" + "\u200b".repeat(40) + "en₁a", "k" + "\u200b".repeat(30) + "e" + "\u200b".repeat(30) + "y₁_",
        "token" + "1".repeat(60) + "x₁", "1".repeat(60) + "a₁b", "a".repeat(15) + "₁",
        // 复核 cf12cf39 必修 1、2：表格里 ENV 式的键；留着没换的数字按换了的读法再认一遍（GLUED_RULES 跑一遍，每处替换都要记下来挪位置）。
        "| MY_KEY²_X | v |\n", "| db_pass₁_x |", "TOKEN₁2ghp_abcdefghijklmnopqrstuvwxyz0123456789 ", "credential²_AKIAABCDEFGHIJKLMNOP ",
        "GITHUB_TOKEN²xdeadbeefcafe12345678 ", "x₁2aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW password=Hunter2xyz ", "Bearer x₁a", "token x₁a ",
        // 复核 7c2e090a 必修 A：键后面紧跟换过的数字再接字母数字 _（两种读法都跑 GLUED_RULES）。
        "AKIAABCDEFGHIJKLMNOP₁_KEY | x ", "ghp_abcdefghijklmnopqrstuvwxyz0123456789₂x ",
        // 复核 7c2e090a 必修 B：JWT 那条以前是平方级（\beyJ 前面的 [A-Za-z0-9_-]*? 每个位置都往后试），纯 ASCII 的也是。
        "₁sk-eyJ", "x₁aa-eyJ", "²sk-eyJ", "²Hunter2xyzeyJxoxb-eyJ", "₁MY_KEY-eyJHunter2xyz", "1sk-eyJ", "-eyJ",
      ].map((p) => [`compatShortPeriod ${JSON.stringify(p)}`, p.repeat(Math.floor(n / p.length))]),
    ),
  });
  const N = 200_000;
  const SMALL = N / 8;
  const MAX_GROWTH = 20;
  const FLOOR_MS = 1;
  const ROUNDS = 5;
  const sized: Record<number, Record<string, string>> = { [SMALL]: makeInputs(SMALL), [N]: makeInputs(N) };
  const once = (input: string): number => {
    const t = performance.now();
    maskSecrets(input);
    return performance.now() - t;
  };
  /** make(n) 造长度约 n 的输入；量 make(SMALL) 和 make(N) 的耗时，倍数要在 MAX_GROWTH 以内。 */
  const expectLinear = (make: (n: number) => string, label: string): void => {
    const small = make(SMALL);
    const large = make(N);
    maskSecrets(small);
    let ts = Infinity;
    let tl = Infinity;
    for (let i = 0; i < ROUNDS; i++) {
      ts = Math.min(ts, once(small));
      tl = Math.min(tl, once(large));
      if (tl / Math.max(ts, FLOOR_MS) < MAX_GROWTH) break;
    }
    const growth = tl / Math.max(ts, FLOOR_MS);
    expect(growth, `${label}: ${ts.toFixed(1)}ms → ${tl.toFixed(1)}ms`).toBeLessThan(MAX_GROWTH);
  };
  // 每个输入末尾都加一个「中」（串里有非 Latin1 的字时，带 i 标志的反向引用每个字慢十倍），再跑一次双字节版本。
  const wide = (s: string): string => s.replace(/a/g, "。").replace(/ /g, "　");
  // 第十轮：再跑两种全角引号的版本（ASCII 引号换成开引号“‘、闭引号”’）。
  const fwOpen = (s: string): string => s.replace(/"/g, "“").replace(/'/g, "‘");
  const fwClose = (s: string): string => s.replace(/"/g, "”").replace(/'/g, "’");
  // 第十一轮：走规范化的版本（开头一个零宽空格；a、=、| 换成全角和框线），每行都要先规范化再打码。
  const zw = (s: string): string => "\u200b" + s;
  const fullwidth = (s: string): string => s.replace(/a/g, "ａ").replace(/=/g, "＝").replace(/\|/g, "│");
  const names = Object.keys(sized[N]);

  it.each(names)("%s, plain and double-byte", (name) => {
    expectLinear((n) => sized[n][name] + "中", name);
    expectLinear((n) => wide(sized[n][name]) + "中", `${name} (双字节)`);
  });

  it.each(names)("%s, full-width quotes", (name) => {
    expectLinear((n) => fwOpen(sized[n][name]) + "中", `${name} (全角引号“‘)`);
    expectLinear((n) => fwClose(sized[n][name]) + "中", `${name} (全角引号”’)`);
  });

  it.each(names)("%s, through the normalizing path", (name) => {
    expectLinear((n) => zw(sized[n][name]) + "中", `${name} (零宽)`);
    expectLinear((n) => fullwidth(sized[n][name]) + "中", `${name} (全角、框线)`);
  });

  it("unclosed quoted values followed by 200KB of double-byte characters", () => {
    // 第六轮：三种引号的值都没闭合，后面跟着二十万个双字节字（以前 52ms，Windows 约 100ms）。
    for (const fill of ["。", "　", "中"]) {
      expectLinear((n) => "DB_PASSWORD=`x DB_PASSWORD='x DB_PASSWORD=\"x key=`x key='x key=\"x token is `x token is 'x" + fill.repeat(n), fill);
    }
    // 只有一个没闭合的值、后面全是双字节字：每条规则只扫一遍，反向引用的慢法在这里显出来。
    for (const head of ['password: "x', "DB_PASSWORD=`x", "API_KEY='x"]) {
      expectLinear((n) => head + "中".repeat(n), head);
    }
  });

  it("one prefix followed by 200KB of one filler", () => {
    for (const head of ["password", "A_KEY_", "password: 'a'", "the password is \"\" ", "password: ''a", "mysql -p", "mysql ", "| DBPASSWORD |\n|-|\n", "ｐａｓｓｗｏｒｄ＝",
      "Authorization: ", "password: |\n", "- name: DB_PASSWORD\n  value: ", " -u \"a:", " --password \"", "pass: ", "htpasswd -b",
      "aws configure set ", "echo ", "--password-stdin", "gh secret set x --body ", "password=\\\n",
      "htpasswd -", "Cookie：", "--password-stdin <<< \"", "  token: |\n    a\n  password: |\n"]) {
      for (const fill of ["中", "1", "`", "“", "\\\n", "')", "A_", "\u200b", "│"]) {
        expectLinear((n) => head + fill.repeat(n / fill.length), `${head} + ${JSON.stringify(fill)}`);
      }
    }
  });

  it("scans the whole text for KEY candidates once per call, whatever the rules rewrite (moveStarts never gives up)", () => {
    // 计时拦不住每条 KEY 规则都整篇重扫（复核 c067e822 变异 E8：本地 30ms 上下，CI 才过 50ms），这里数整篇扫描的次数：
    // keyStarts 每扫一次，KEY_NAME_AT（gi，源码是键名的分支）都从 lastIndex 0 开始 exec 一次（两种候选一起找，只扫一遍）。
    // 手动换 exec 只数次数（spyOn 会把每次调用的参数都存下来）；输入用 2KB 的，次数和长度无关。
    const exec = RegExp.prototype.exec;
    let scans = 0;
    RegExp.prototype.exec = function (this: RegExp, str: string) {
      if (this.lastIndex === 0 && this.flags === "gi" && this.source.startsWith("(?:password|passwd|")) scans++;
      return exec.call(this, str);
    };
    try {
      // 复核 adf2412e：块标量的 | 或 > 后面先跟空行，开头的空行和值一起换掉，差异从空白开始（以前整篇扫 2 次）。
      const blank = ["password: |\n\n  abc\n", "password: |\n \n  abc\n", "token: >\r\n\r\n  abc\r\n", "password: |\n\n\n  [Rabc\n"];
      for (const head of ["", REWRITE_EACH_KEY_RULE, REWRITE_BRACKET_VALUES, "mysql -pAbc token=Hunter2xyz -pDef\n", "mysql -p[Rabc TOKEN=[Rx -p[Rd\n", ...blank, blank.join("") + REWRITE_EACH_KEY_RULE]) {
        for (const fill of ["pwds_1", "tokens_1", "PWDS_", "pwds_pwd=,", "tokens_tokens_=,", "密码是，", "password=[Rx ", "token: |\n  [Rv\n"]) {
          for (const input of [head + fill.repeat(2000 / fill.length), zw(head + fill.repeat(2000 / fill.length))]) {
            scans = 0;
            maskSecrets(input);
            expect(scans, JSON.stringify(input.slice(0, 60))).toBe(1);
          }
        }
      }
    } finally {
      RegExp.prototype.exec = exec;
    }
  });

  it("checks each non-empty header cell once, skipping the empty ones", () => {
    // 很多空格子的表头：空格子不跑表头正则（以前每格都跑两三条，200KB 约 30ms；计时拦不住，这里数调用次数）。
    const spy = vi.spyOn(RegExp.prototype, "test");
    try {
      maskSecrets("|".repeat(5000) + "key\n|-|\n| v4lue |");
      expect(spy.mock.calls.length).toBeLessThan(500);
    } finally {
      spy.mockRestore();
    }
  });
});
