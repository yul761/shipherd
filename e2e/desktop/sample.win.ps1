# e2e 的桌面守卫（Windows，e2e/desktop/guard.ts 起它）。只查前台窗口是不是这个工作目录起的 Electron。
param([string]$Marker)
# 任何一步出错都让脚本退出：守卫会因此失败，而不是什么都没查到也通过。
$ErrorActionPreference = "Stop"
Add-Type -Namespace Shipherd -Name Desktop -MemberDefinition @'
[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr window, out uint processId);
'@
$seen = @{}
$found = @{}
$parent = (Get-CimInstance Win32_Process -Filter "ProcessId=$PID").ParentProcessId
# 打 R 之前先真的调一次。
[void][Shipherd.Desktop]::GetForegroundWindow()
[Console]::Out.WriteLine("R")
$n = 0
while ($true) {
  $window = [Shipherd.Desktop]::GetForegroundWindow()
  $id = [uint32]0
  [void][Shipherd.Desktop]::GetWindowThreadProcessId($window, [ref]$id)
  if ($id -ne 0 -and -not $seen.ContainsKey($id)) {
    $process = Get-Process -Id $id -ErrorAction SilentlyContinue
    $path = $process.Path
    if ($path -and $path.StartsWith($Marker, [System.StringComparison]::OrdinalIgnoreCase) -and $path.EndsWith("electron.exe", [System.StringComparison]::OrdinalIgnoreCase)) {
      $seen[$id] = $true
      # 时间和标题用来对上是哪个用例。
      [Console]::Out.WriteLine("V front $id became the foreground window at $([DateTime]::UtcNow.ToString('HH:mm:ss.fff'))Z '$($process.MainWindowTitle)'")
    }
  }
  $n++
  # 证明认得出测试起的 Electron（不只是「没看到违规」）。
  if ($n % 5 -eq 0) {
    foreach ($p in @(Get-Process -Name electron -ErrorAction SilentlyContinue)) {
      # 进程可能在两次读 Path 之间退出：只读一次，存下来再判断（和上面查前台窗口一样）。
      $exe = $p.Path
      if ($exe -and $exe.StartsWith($Marker, [System.StringComparison]::OrdinalIgnoreCase) -and -not $found.ContainsKey($p.Id)) {
        $found[$p.Id] = $true
        [Console]::Out.WriteLine("S $($p.Id)")
      }
    }
  }
  # 被强杀的 Playwright 不会收尾：父进程没了就退出。
  if ($n % 50 -eq 0 -and -not (Get-Process -Id $parent -ErrorAction SilentlyContinue)) { break }
  if ($n % 50 -eq 0) { [Console]::Out.WriteLine("H $n") }
  Start-Sleep -Milliseconds 100
}
