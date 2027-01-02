$ErrorActionPreference = 'Stop'
$path = $env:SPITZLI_ACL_PATH
$current = [Security.Principal.WindowsIdentity]::GetCurrent().User
$sid = [Security.Principal.SecurityIdentifier]
if ($env:SPITZLI_ACL_OPERATION -eq 'protect') {
    $acl = [Security.AccessControl.FileSecurity]::new()
    $acl.SetOwner($current)
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($current, 'FullControl', 'Allow'))
    [IO.File]::SetAccessControl($path, $acl)
}
$acl = [IO.File]::GetAccessControl($path)
if ($acl.GetOwner($sid).Value -ne $current.Value) { exit 1 }
$allowed = @($current.Value, 'S-1-5-18', 'S-1-5-32-544')
$own = $false
foreach ($rule in $acl.GetAccessRules($true, $true, $sid)) {
    if ($rule.AccessControlType -ne 'Allow') { continue }
    if ($rule.IdentityReference.Value -notin $allowed) { exit 1 }
    if ($rule.IdentityReference.Value -eq $current.Value) { $own = $true }
}
if (-not $own) { exit 1 }
