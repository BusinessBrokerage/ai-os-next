# AI-OS v3.0 - Zero-token review and CI finding sync for CodeRabbit, DeepSource, and GitHub Actions.
# Writes deduplicated unhandled findings to REVIEW_FINDINGS.md and maintains .opencode/review-state.json.
[CmdletBinding()]
param(
    [int]$PrNumber = 0,
    [switch]$FetchOnly,
    [switch]$ResolveFixed,
    [string[]]$FixedThreadIds = @()
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

$GhExe = "C:\Program Files\GitHub CLI\gh.exe"
$Repo = "BusinessBrokerage/ai-os-next"
$Owner = "BusinessBrokerage"
$RepoName = "ai-os-next"
$StatePath = Join-Path $RepoRoot ".opencode\review-state.json"
$ReportPath = Join-Path $RepoRoot "REVIEW_FINDINGS.md"
$StateDir = Split-Path -Parent $StatePath

function Write-Utf8NoBom {
    param(
        [string]$Path,
        [string]$Content
    )
    $dir = Split-Path -Parent $Path
    if ($dir -and -not (Test-Path $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    $normalized = ($Content -replace "`r`n", "`n") -replace "`r", "`n"
    $enc = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $normalized, $enc)
}

function Invoke-Gh {
    param(
        [string[]]$GhArgs,
        [switch]$AllowFailure
    )
    if (-not (Test-Path $GhExe)) {
        throw "GitHub CLI not found at $GhExe"
    }
    $oldEap = $ErrorActionPreference
    $errFile = [System.IO.Path]::GetTempFileName()
    $stderr = ""
    $ErrorActionPreference = "Continue"
    try {
        $raw = @(& $GhExe @GhArgs 2>$errFile)
        $code = $LASTEXITCODE
        if (Test-Path $errFile) {
            $stderr = ([System.IO.File]::ReadAllText($errFile) -replace "`r`n", "`n").Trim()
        }
    }
    finally {
        $ErrorActionPreference = $oldEap
        Remove-Item -Path $errFile -Force -ErrorAction SilentlyContinue
    }
    $lines = @($raw | ForEach-Object { $_.ToString() })
    $text = $lines -join "`n"
    if ($code -ne 0 -and -not $AllowFailure) {
        $detail = $text
        if (-not [string]::IsNullOrWhiteSpace($stderr)) {
            if (-not [string]::IsNullOrWhiteSpace($detail)) { $detail += "`n" }
            $detail += $stderr
        }
        throw "gh $($GhArgs -join ' ') failed (exit $code): $detail"
    }
    return [pscustomobject]@{
        ExitCode = $code
        Text = $text
        StdErr = $stderr
    }
}

function Convert-PaginatedText {
    param([string]$Text)
    if ([string]::IsNullOrWhiteSpace($Text)) {
        return @()
    }
    $parsed = ConvertFrom-Json -InputObject $Text
    $items = New-Object System.Collections.ArrayList
    foreach ($page in @($parsed)) {
        if ($null -eq $page) { continue }
        if ($page -is [System.Array]) {
            foreach ($item in $page) {
                if ($null -ne $item) { [void]$items.Add($item) }
            }
            continue
        }
        $propNames = @($page.PSObject.Properties | ForEach-Object { $_.Name })
        $expanded = $false
        foreach ($containerProp in @("check_runs", "workflow_runs", "items")) {
            if ($propNames -contains $containerProp) {
                foreach ($item in @($page.$containerProp)) {
                    if ($null -ne $item) { [void]$items.Add($item) }
                }
                $expanded = $true
                break
            }
        }
        if (-not $expanded) {
            [void]$items.Add($page)
        }
    }
    return @($items)
}

function Get-PaginatedItems {
    param([string]$Endpoint)
    $res = Invoke-Gh -GhArgs @("api", "--paginate", "--slurp", "-H", "Accept: application/vnd.github+json", $Endpoint)
    return @(Convert-PaginatedText -Text $res.Text)
}

function Get-TextHash {
    param([string]$Text)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($Text)
        $hash = $sha.ComputeHash($bytes)
        return ([System.BitConverter]::ToString($hash) -replace "-", "").ToLowerInvariant()
    }
    finally {
        $sha.Dispose()
    }
}

function New-EmptyReviewState {
    return [pscustomobject]@{
        processed_ids = @()
        skipped_ids = @()
        attempts_by_sha = [pscustomobject]@{}
    }
}

function Read-ReviewState {
    $obj = $null
    if (Test-Path $StatePath) {
        for ($attempt = 0; $attempt -lt 3; $attempt++) {
            try {
                $raw = [System.IO.File]::ReadAllText($StatePath, [System.Text.Encoding]::UTF8)
                $obj = ConvertFrom-Json -InputObject $raw
                if ($obj -is [pscustomobject]) { break }
            }
            catch {
                $obj = $null
                Start-Sleep -Milliseconds 150
            }
        }
    }
    if ($null -eq $obj -or $obj -isnot [pscustomobject]) {
        $obj = New-EmptyReviewState
    }
    foreach ($name in @("processed_ids", "skipped_ids")) {
        $prop = $obj.PSObject.Properties[$name]
        if ($null -eq $prop) {
            $obj | Add-Member -NotePropertyName $name -NotePropertyValue @() -Force
        }
        else {
            $clean = @($prop.Value | Where-Object { -not [string]::IsNullOrWhiteSpace([string]$_) } | ForEach-Object { [string]$_ })
            $obj | Add-Member -NotePropertyName $name -NotePropertyValue $clean -Force
        }
    }
    $attemptsProp = $obj.PSObject.Properties["attempts_by_sha"]
    if ($null -eq $attemptsProp -or $null -eq $attemptsProp.Value -or $attemptsProp.Value -isnot [pscustomobject]) {
        $obj | Add-Member -NotePropertyName "attempts_by_sha" -NotePropertyValue ([pscustomobject]@{}) -Force
    }
    return $obj
}

function Save-ReviewState {
    param($State)
    $json = $State | ConvertTo-Json -Depth 10
    Write-Utf8NoBom -Path $StatePath -Content $json
}

function Resolve-FixedThreads {
    param([string[]]$ThreadIds)
    $mutation = 'mutation($id:ID!){ resolveReviewThread(input:{threadId:$id}) { thread { id isResolved } } }'
    $failed = $false
    foreach ($tid in $ThreadIds) {
        if ([string]::IsNullOrWhiteSpace($tid)) { continue }
        $res = Invoke-Gh -GhArgs @("api", "graphql", "-f", "query=$mutation", "-F", "id=$tid") -AllowFailure
        if ($res.ExitCode -eq 0) {
            Write-Host "Resolved review thread $tid"
        }
        else {
            Write-Warning "Failed to resolve review thread $tid`: $($res.Text)"
            $failed = $true
        }
    }
    if ($failed) { return 1 }
    return 0
}

function Get-MainSha {
    $res = Invoke-Gh -GhArgs @("api", "repos/$Repo/git/ref/heads/main") -AllowFailure
    if ($res.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($res.Text)) {
        try {
            $obj = ConvertFrom-Json -InputObject $res.Text
            if ($obj.object.sha) { return [string]$obj.object.sha }
        }
        catch { }
    }
    try {
        $local = @(& git rev-parse HEAD 2>$null)
        if ($LASTEXITCODE -eq 0 -and $local.Count -gt 0) {
            return ([string]$local[0]).Trim()
        }
    }
    catch { }
    return ""
}

function Get-PrContext {
    param([int]$Number)
    if ($Number -le 0) {
        $res = Invoke-Gh -GhArgs @("pr", "list", "-R", $Repo, "--state", "open", "--limit", "1", "--json", "number,headRefOid,title,url,headRefName") -AllowFailure
        if ($res.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($res.Text)) { return $null }
        try {
            $arr = @(ConvertFrom-Json -InputObject $res.Text)
            if ($arr.Count -eq 0 -or $null -eq $arr[0]) { return $null }
            return $arr[0]
        }
        catch { return $null }
    }
    $res = Invoke-Gh -GhArgs @("pr", "view", [string]$Number, "-R", $Repo, "--json", "number,headRefOid,title,url,headRefName") -AllowFailure
    if ($res.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($res.Text)) {
        throw "Unable to load PR #$Number`: $($res.Text)"
    }
    return (ConvertFrom-Json -InputObject $res.Text)
}

function Test-CodeRabbitAuthor {
    param([string]$Login)
    if ([string]::IsNullOrWhiteSpace($Login)) { return $false }
    return ($Login -match "(?i)coderabbit")
}

function Test-CodeRabbitActionable {
    param([string]$Body)
    if ([string]::IsNullOrWhiteSpace($Body)) { return $false }
    if ($Body -match "(?i)no actionable comments|actionable comments posted:\s*0\b") { return $false }
    if ($Body -match "(?i)actionable comments posted:\s*[1-9]") { return $true }
    if ($Body -match "(?i)potential issue|outside diff range|nitpick|review details|actionable finding") { return $true }
    if ($Body -match "(?i)<!--\s*This is an auto-generated comment: summarize by coderabbit\.ai\s*-->") { return $false }
    return $false
}

function Get-PlainText {
    param([string]$Text)
    if ($null -eq $Text) { return "" }
    $clean = $Text -replace "(?s)<!--.*?-->", ""
    $clean = $clean -replace "<[^>]+>", " "
    $clean = $clean -replace "&nbsp;", " "
    $clean = $clean -replace "&amp;", "&"
    $clean = $clean -replace "&#39;", "'"
    $clean = $clean -replace "&quot;", '"'
    return $clean
}

function Get-TitleFromText {
    param([string]$Text)
    $plain = Get-PlainText -Text $Text
    $first = ($plain -split "`n" |
        ForEach-Object { ($_ -replace '^[#>*_`\-\s]+', '' -replace '[*_`]+', '').Trim() } |
        Where-Object { $_ -ne "" } |
        Select-Object -First 1)
    if ([string]::IsNullOrWhiteSpace($first)) { return "Review finding" }
    if ($first.Length -gt 120) {
        return $first.Substring(0, 117) + "..."
    }
    return $first
}

function Get-SeverityFromText {
    param([string]$Text)
    if ($Text -match "(?i)\bcritical\b|\bblocker\b|\bhigh\b|\bsecurity\b") { return "High" }
    if ($Text -match "(?i)\bmajor\b|\bbug risk\b|\berror\b") { return "Major" }
    if ($Text -match "(?i)\bminor\b") { return "Minor" }
    if ($Text -match "(?i)nitpick|trivial|style") { return "Nitpick" }
    return "Info"
}

function Get-CategoryFromText {
    param(
        [string]$Text,
        [string]$Kind
    )
    if ($Text -match "(?i)\bsecurity\b|vulnerab|secret|credential|injection|xss|csrf|ssrf|authentication|authorization|taint|exfiltrat|path traversal|unsafe|CWE-\d+|CVE-\d+") {
        return "Security"
    }
    if ($Text -match "(?i)panic!?|\bpanics?\b|unwrap\s*\(|unwrap_err|expect\s*\(|out[- ]of[- ]bounds|index out of range|division by zero|null pointer|nil pointer|segfault") {
        return "Panic / Unwrap"
    }
    if ($Kind -eq "ci" -or $Kind -eq "annotation" -or $Kind -eq "workflow") {
        return "CI / Build"
    }
    if ($Text -match "(?i)bug risk|\bbug\b|\berror\b|exception|fail(?:ure|ed)?|incorrect|leak|race condition|deadlock|overflow|underflow|off[- ]by[- ]one|regression|broken") {
        return "Bug Risk"
    }
    return "Other"
}

function Add-Finding {
    param(
        [string]$Id,
        [string]$Source,
        [string]$Kind,
        [string]$Title = "",
        [string]$Body = "",
        [string]$Path = "",
        [int]$Line = 0,
        [string]$Severity = "",
        [string]$ThreadId = "",
        [string]$Url = "",
        [string]$Category = ""
    )
    if ([string]::IsNullOrWhiteSpace($Id)) { return }
    if ([string]::IsNullOrWhiteSpace($Body) -and [string]::IsNullOrWhiteSpace($Title)) { return }
    if ($null -eq $Body) { $Body = "" }
    $Body = (($Body -replace "`r`n", "`n") -replace "`r", "`n").Trim()
    if ($Body.Length -gt 12000) {
        $Body = $Body.Substring(0, 12000) + "`n`n_[body truncated by ai-review-sync]_"
    }
    $plain = Get-PlainText -Text ($Title + "`n" + $Body)
    if ([string]::IsNullOrWhiteSpace($Severity)) { $Severity = Get-SeverityFromText -Text $plain }
    if ([string]::IsNullOrWhiteSpace($Category)) { $Category = Get-CategoryFromText -Text $plain -Kind $Kind }
    if ([string]::IsNullOrWhiteSpace($Title)) { $Title = Get-TitleFromText -Text $Body }
    $normalized = (($Body -replace "\s+", " ").Trim().ToLowerInvariant())
    $fingerprint = Get-TextHash -Text "$Source|$Path|$Line|$normalized"
    [void]$script:AllFindings.Add([pscustomobject]@{
        Id = $Id
        Source = $Source
        Kind = $Kind
        Title = $Title
        Body = $Body
        Path = $Path
        Line = $Line
        Severity = $Severity
        Category = $Category
        ThreadId = $ThreadId
        Url = $Url
        Fingerprint = $fingerprint
    })
}

function Get-CodeRabbitFindings {
    param($Pr)
    if ($null -eq $Pr) { return }
    $prNumber = [int]$Pr.number
    $threadQuery = @'
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          originalLine
          comments(first: 20) {
            nodes {
              databaseId
              author { login }
              body
              url
              createdAt
            }
          }
        }
      }
    }
  }
}
'@

    try {
        $comments = @(Get-PaginatedItems "repos/$Repo/issues/$prNumber/comments?per_page=100")
        foreach ($comment in $comments) {
            if ($null -eq $comment) { continue }
            $login = ""
            if ($comment.user) { $login = [string]$comment.user.login }
            if (-not (Test-CodeRabbitAuthor -Login $login)) { continue }
            $body = [string]$comment.body
            if (-not (Test-CodeRabbitActionable -Body $body)) { continue }
            Add-Finding -Id "cr-issue:$($comment.id)" -Source "CodeRabbit" -Kind "summary" -Title (Get-TitleFromText -Text $body) -Body $body -Url ([string]$comment.html_url)
        }
    }
    catch {
        Write-Warning "CodeRabbit issue comments fetch failed: $($_.Exception.Message)"
    }

    try {
        $reviews = @(Get-PaginatedItems "repos/$Repo/pulls/$prNumber/reviews?per_page=100")
        foreach ($review in $reviews) {
            if ($null -eq $review) { continue }
            $login = ""
            if ($review.user) { $login = [string]$review.user.login }
            if (-not (Test-CodeRabbitAuthor -Login $login)) { continue }
            if ([string]$review.state -eq "DISMISSED") { continue }
            $body = [string]$review.body
            if (-not (Test-CodeRabbitActionable -Body $body)) { continue }
            Add-Finding -Id "cr-review:$($review.id)" -Source "CodeRabbit" -Kind "summary" -Title (Get-TitleFromText -Text $body) -Body $body -Url ([string]$review.html_url)
        }
    }
    catch {
        Write-Warning "CodeRabbit review summaries fetch failed: $($_.Exception.Message)"
    }

    try {
        $res = Invoke-Gh -GhArgs @("api", "graphql", "-f", "query=$threadQuery", "-F", "owner=$Owner", "-F", "name=$RepoName", "-F", "number=$prNumber")
        $gql = ConvertFrom-Json -InputObject $res.Text
        if ($gql.errors) {
            throw ($gql.errors | ConvertTo-Json -Compress)
        }
        $threads = @($gql.data.repository.pullRequest.reviewThreads.nodes)
        foreach ($thread in $threads) {
            if ($null -eq $thread) { continue }
            if ([bool]$thread.isResolved) { continue }
            $commentNodes = @($thread.comments.nodes)
            $crNodes = @($commentNodes | Where-Object {
                $_.author -and (Test-CodeRabbitAuthor -Login ([string]$_.author.login))
            })
            if ($crNodes.Count -eq 0) { continue }
            $parts = @()
            foreach ($node in $crNodes) {
                $login = [string]$node.author.login
                $created = [string]$node.createdAt
                $nodeBody = (([string]$node.body) -replace "`r`n", "`n").Trim()
                $parts += "**@$login** ($created):`n$nodeBody"
            }
            $body = $parts -join "`n`n---`n`n"
            $line = 0
            if ($null -ne $thread.line) { $line = [int]$thread.line }
            elseif ($null -ne $thread.originalLine) { $line = [int]$thread.originalLine }
            $url = ""
            if ($crNodes[0].url) { $url = [string]$crNodes[0].url }
            $title = Get-TitleFromText -Text $body
            Add-Finding -Id "cr-thread:$($thread.id)" -Source "CodeRabbit" -Kind "thread" -Title $title -Body $body -Path ([string]$thread.path) -Line $line -ThreadId ([string]$thread.id) -Url $url
        }
    }
    catch {
        Write-Warning "CodeRabbit reviewThreads fetch failed: $($_.Exception.Message)"
    }
}

function Get-CheckFindings {
    param([string[]]$Shas)
    $seenSha = @{}
    foreach ($sha in $Shas) {
        if ([string]::IsNullOrWhiteSpace($sha)) { continue }
        if ($seenSha.ContainsKey($sha)) { continue }
        $seenSha[$sha] = $true
        try {
            $runs = @(Get-PaginatedItems "repos/$Repo/commits/$sha/check-runs?per_page=100")
        }
        catch {
            Write-Warning "Check-runs fetch failed for $sha`: $($_.Exception.Message)"
            continue
        }
        foreach ($cr in $runs) {
            if ($null -eq $cr) { continue }
            $appSlug = ""
            if ($cr.app -and $cr.app.slug) { $appSlug = [string]$cr.app.slug }
            $checkName = [string]$cr.name
            $isDeepSource = ($appSlug -match "(?i)deepsource") -or ($checkName -match "(?i)deepsource")
            $source = "CI / GitHub Actions"
            if ($isDeepSource) { $source = "DeepSource" }
            $status = [string]$cr.status
            $conclusion = [string]$cr.conclusion
            $failed = ($status -eq "completed" -and $conclusion -in @("failure", "timed_out", "startup_failure", "action_required"))
            if ($failed) {
                $title = "$checkName failed"
                $summary = ""
                $text = ""
                if ($cr.output) {
                    if ($cr.output.title) { $title = [string]$cr.output.title }
                    if ($cr.output.summary) { $summary = [string]$cr.output.summary }
                    if ($cr.output.text) { $text = [string]$cr.output.text }
                }
                $bodyParts = @()
                if (-not [string]::IsNullOrWhiteSpace($summary)) { $bodyParts += $summary }
                if (-not [string]::IsNullOrWhiteSpace($text)) { $bodyParts += $text }
                if ($bodyParts.Count -eq 0) {
                    $bodyParts += "Check run '$checkName' completed with conclusion '$conclusion' on commit $sha."
                }
                $body = ($bodyParts -join "`n`n")
                $body += "`n`n- Check: $checkName`n- App: $appSlug`n- Conclusion: $conclusion`n- SHA: $sha`n- Details: $($cr.html_url)"
                Add-Finding -Id "check:$($cr.id)" -Source $source -Kind "ci" -Title $title -Body $body -Url ([string]$cr.html_url)
            }

            $annotationCount = 0
            if ($cr.output -and $null -ne $cr.output.annotations_count) {
                try { $annotationCount = [int]$cr.output.annotations_count } catch { $annotationCount = 0 }
            }
            if ($annotationCount -gt 0) {
                $annRes = Invoke-Gh -GhArgs @("api", "--paginate", "--slurp", "repos/$Repo/check-runs/$($cr.id)/annotations?per_page=100") -AllowFailure
                if ($annRes.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($annRes.Text)) {
                    $annotations = @(Convert-PaginatedText -Text $annRes.Text)
                    $idx = 0
                    foreach ($ann in $annotations) {
                        $idx++
                        if ($null -eq $ann) { continue }
                        $level = [string]$ann.annotation_level
                        if ($level -eq "notice") { continue }
                        $annTitle = "Check annotation"
                        if ($ann.title) { $annTitle = [string]$ann.title }
                        $msg = [string]$ann.message
                        if ($ann.raw_details) {
                            $msg += "`n`n" + [string]$ann.raw_details
                        }
                        $line = 0
                        if ($null -ne $ann.start_line) { try { $line = [int]$ann.start_line } catch { $line = 0 } }
                        $sev = "Info"
                        if ($level -eq "failure") { $sev = "Error" }
                        elseif ($level -eq "warning") { $sev = "Warning" }
                        $annId = "annotation:$($cr.id):${idx}:" + (Get-TextHash -Text "$($ann.path)|$line|$msg").Substring(0, 12)
                        $annUrl = [string]$cr.html_url
                        if ($ann.blob_href) { $annUrl = [string]$ann.blob_href }
                        Add-Finding -Id $annId -Source $source -Kind "annotation" -Title $annTitle -Body $msg -Path ([string]$ann.path) -Line $line -Severity $sev -Url $annUrl
                    }
                }
            }
        }
    }
}

function Get-WorkflowFailureFindings {
    param([string[]]$Shas)
    $seenRuns = @{}
    foreach ($sha in $Shas) {
        if ([string]::IsNullOrWhiteSpace($sha)) { continue }
        $res = Invoke-Gh -GhArgs @("run", "list", "-R", $Repo, "--commit", $sha, "--limit", "30", "--json", "databaseId,workflowName,status,conclusion,url,headSha") -AllowFailure
        if ($res.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($res.Text)) { continue }
        try {
            $runs = @(ConvertFrom-Json -InputObject $res.Text)
        }
        catch {
            continue
        }
        foreach ($run in $runs) {
            if ($null -eq $run) { continue }
            if ([string]$run.headSha -ne $sha) { continue }
            $conclusion = [string]$run.conclusion
            if ($conclusion -notin @("failure", "timed_out", "startup_failure")) { continue }
            $runId = [string]$run.databaseId
            if ([string]::IsNullOrWhiteSpace($runId)) { continue }
            if ($seenRuns.ContainsKey($runId)) { continue }
            $seenRuns[$runId] = $true
            $tail = ""
            $view = Invoke-Gh -GhArgs @("run", "view", $runId, "-R", $Repo, "--log-failed") -AllowFailure
            if ($view.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($view.Text)) {
                $rawLines = @($view.Text -split "`n" | ForEach-Object {
                    ($_ -replace "`r$", "") -replace "\x1b\[[0-9;]*[A-Za-z]", ""
                })
                $tail = (@($rawLines | Select-Object -Last 40) -join "`n").Trim()
            }
            if ([string]::IsNullOrWhiteSpace($tail)) {
                $tail = "(no failed log lines returned by gh run view --log-failed)"
            }
            $workflowName = [string]$run.workflowName
            [void]$script:FailedRuns.Add([pscustomobject]@{
                RunId = $runId
                WorkflowName = $workflowName
                Url = [string]$run.url
                Tail = $tail
                Sha = $sha
            })
            $body = "GitHub Actions workflow '$workflowName' failed for commit $sha (run $runId).`n`n$tail`n`nRun URL: $($run.url)"
            Add-Finding -Id "workflow-run:$runId" -Source "CI / GitHub Actions" -Kind "workflow" -Title "Workflow failed: $workflowName" -Body $body -Severity "Error" -Url ([string]$run.url)
        }
    }
}

function Map-DeepSourceSeverity {
    param([string]$Severity)
    $s = ([string]$Severity).ToUpperInvariant()
    if ($s -eq "CRITICAL") { return "Critical" }
    if ($s -eq "MAJOR") { return "Major" }
    if ($s -eq "MINOR") { return "Minor" }
    return "Info"
}

function Get-DeepSourceFindings {
    if ([string]::IsNullOrWhiteSpace($env:DEEPSOURCE_TOKEN)) { return }
    $query = @'
query($login: String!, $name: String!, $vcs: VCSProvider!) {
  repository(login: $login, name: $name, vcsProvider: $vcs) {
    issues(first: 100) {
      edges {
        node {
          id
          issue {
            shortcode
            title
            category
            severity
            shortDescription
          }
          occurrences(first: 25) {
            edges {
              node {
                path
                beginLine
                endLine
                title
              }
            }
          }
        }
      }
    }
  }
}
'@
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        $payload = @{
            query = $query
            variables = @{
                login = $Owner
                name = $RepoName
                vcs = "GITHUB"
            }
        }
        $jsonBody = $payload | ConvertTo-Json -Depth 10 -Compress
        $headers = @{ Authorization = "Bearer $($env:DEEPSOURCE_TOKEN)" }
        $resp = Invoke-RestMethod -Uri "https://api.deepsource.com/graphql/" -Method Post -Headers $headers -ContentType "application/json" -Body $jsonBody -TimeoutSec 30
        if ($resp.errors) {
            Write-Warning "DeepSource GraphQL errors: $($resp.errors | ConvertTo-Json -Compress)"
            return
        }
        $edges = @($resp.data.repository.issues.edges)
        foreach ($edge in $edges) {
            if ($null -eq $edge -or $null -eq $edge.node) { continue }
            $node = $edge.node
            if ($null -eq $node.issue) { continue }
            $issue = $node.issue
            $category = ([string]$issue.category).ToUpperInvariant()
            if ($category -notin @("BUG_RISK", "SECURITY")) { continue }
            $findingCategory = "Bug Risk"
            if ($category -eq "SECURITY") { $findingCategory = "Security" }
            $severity = Map-DeepSourceSeverity -Severity ([string]$issue.severity)
            $shortcode = [string]$issue.shortcode
            $issueTitle = [string]$issue.title
            $shortDesc = [string]$issue.shortDescription
            $occEdges = @($node.occurrences.edges)
            if ($occEdges.Count -eq 0) {
                $body = "DeepSource $shortcode [$category/$($issue.severity)]: $issueTitle`n`n$shortDesc"
                Add-Finding -Id "deepsource:$($node.id)" -Source "DeepSource" -Kind "deepsource" -Title $issueTitle -Body $body -Severity $severity -Category $findingCategory
                continue
            }
            foreach ($oe in $occEdges) {
                if ($null -eq $oe -or $null -eq $oe.node) { continue }
                $occ = $oe.node
                $path = [string]$occ.path
                $line = 0
                if ($null -ne $occ.beginLine) { try { $line = [int]$occ.beginLine } catch { $line = 0 } }
                $title = $issueTitle
                if ($occ.title) { $title = [string]$occ.title }
                $body = "DeepSource $shortcode [$category/$($issue.severity)]: $issueTitle`n`n$shortDesc"
                if ($occ.title -and ([string]$occ.title -ne $issueTitle)) {
                    $body += "`n`nOccurrence: $($occ.title)"
                }
                Add-Finding -Id "deepsource:$($node.id):${path}:${line}" -Source "DeepSource" -Kind "deepsource" -Title $title -Body $body -Path $path -Line $line -Severity $severity -Category $findingCategory
            }
        }
    }
    catch {
        Write-Warning "DeepSource GraphQL query skipped/failed: $($_.Exception.Message)"
    }
}

function Build-Report {
    param(
        $Pr,
        [string]$MainSha,
        [string[]]$HeadShas,
        $Findings
    )
    $lines = New-Object System.Collections.Generic.List[string]
    $lines.Add("# AI-OS Review & CI Findings")
    $lines.Add("")
    $lines.Add("- Generated (UTC): $((Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ"))")
    if ($null -ne $Pr) {
        $lines.Add("- PR: #$([int]$Pr.number) - $([string]$Pr.title) ($([string]$Pr.url))")
        $lines.Add("- PR head SHA: $([string]$Pr.headRefOid)")
    }
    else {
        $lines.Add("- PR: none open")
    }
    $lines.Add("- Main SHA: $MainSha")
    $lines.Add("- Actionable unhandled findings: $($Findings.Count)")
    $lines.Add("")

    $groups = @(
        @{ Key = "Security"; Title = "Security" },
        @{ Key = "Bug Risk"; Title = "Bug Risk" },
        @{ Key = "Panic / Unwrap"; Title = "Panic / Unwrap" },
        @{ Key = "CI / Build"; Title = "CI / Build" },
        @{ Key = "Other"; Title = "Other Findings" }
    )
    foreach ($group in $groups) {
        $items = @($Findings | Where-Object { $_.Category -eq $group.Key })
        if ($items.Count -eq 0) { continue }
        $lines.Add("## $($group.Title)")
        $lines.Add("")
        foreach ($f in $items) {
            $heading = $f.Title
            if (-not [string]::IsNullOrWhiteSpace($f.Severity)) {
                $heading = "[$($f.Severity)] $heading"
            }
            $lines.Add("### $heading")
            $lines.Add("")
            $lines.Add("- **ID:** ``$($f.Id)``")
            $lines.Add("- **Source:** $($f.Source)")
            $location = "_PR / repository level_"
            if (-not [string]::IsNullOrWhiteSpace($f.Path)) {
                if ($f.Line -gt 0) {
                    $location = "``$($f.Path):$($f.Line)``"
                }
                else {
                    $location = "``$($f.Path)``"
                }
            }
            else {
                $location = "_PR / repository level_"
            }
            $lines.Add("- **Location:** $location")
            if (-not [string]::IsNullOrWhiteSpace($f.ThreadId)) {
                $lines.Add("- **Thread ID:** ``$($f.ThreadId)``")
            }
            if (-not [string]::IsNullOrWhiteSpace($f.Url)) {
                $lines.Add("- **URL:** $($f.Url)")
            }
            $lines.Add("")
            $lines.Add($f.Body)
            $lines.Add("")
        }
    }

    if ($script:FailedRuns.Count -gt 0) {
        $lines.Add("## CI Failure Tail")
        $lines.Add("")
        foreach ($run in $script:FailedRuns) {
            $lines.Add("### $($run.WorkflowName) (run $($run.RunId))")
            $lines.Add("")
            $lines.Add("- **SHA:** ``$($run.Sha)``")
            $lines.Add("- **URL:** $($run.Url)")
            $lines.Add("")
            $lines.Add("````text")
            $lines.Add($run.Tail)
            $lines.Add("````")
            $lines.Add("")
        }
    }

    return (($lines -join "`n").TrimEnd() + "`n")
}

# Normalize -FixedThreadIds so comma/space-separated thread IDs are accepted.
$normalizedFixedIds = @()
foreach ($item in @($FixedThreadIds)) {
    if ([string]::IsNullOrWhiteSpace($item)) { continue }
    foreach ($part in ($item -split "[,\s]+")) {
        if (-not [string]::IsNullOrWhiteSpace($part)) { $normalizedFixedIds += $part.Trim() }
    }
}

if ($ResolveFixed) {
    if ($normalizedFixedIds.Count -eq 0) {
        Write-Host "No fixed review thread IDs supplied; nothing to resolve."
        exit 0
    }
    $resolveCode = Resolve-FixedThreads -ThreadIds $normalizedFixedIds
    exit $resolveCode
}

$state = Read-ReviewState
if (-not (Test-Path $StatePath)) {
    Save-ReviewState -State $state
}

$pr = $null
if ($PrNumber -gt 0) {
    $pr = Get-PrContext -Number $PrNumber
}
else {
    $pr = Get-PrContext -Number 0
    if ($null -ne $pr) { $PrNumber = [int]$pr.number }
}

$mainSha = Get-MainSha
$trackedShas = @()
if (-not [string]::IsNullOrWhiteSpace($mainSha)) { $trackedShas += $mainSha }
$headShas = @()
if ($null -ne $pr -and -not [string]::IsNullOrWhiteSpace([string]$pr.headRefOid)) {
    $headShas += [string]$pr.headRefOid
    if ($trackedShas -notcontains [string]$pr.headRefOid) {
        $trackedShas += [string]$pr.headRefOid
    }
}

$script:AllFindings = New-Object System.Collections.ArrayList
$script:FailedRuns = New-Object System.Collections.ArrayList

Get-CodeRabbitFindings -Pr $pr
Get-CheckFindings -Shas $trackedShas
Get-WorkflowFailureFindings -Shas $trackedShas
Get-DeepSourceFindings

$handled = @{}
foreach ($id in @($state.processed_ids) + @($state.skipped_ids)) {
    if (-not [string]::IsNullOrWhiteSpace([string]$id)) {
        $handled[[string]$id] = $true
    }
}

$uniqueFindings = New-Object System.Collections.ArrayList
$seenIds = @{}
$seenFingerprints = @{}
foreach ($finding in $script:AllFindings) {
    if ($handled.ContainsKey($finding.Id)) { continue }
    if ($seenIds.ContainsKey($finding.Id)) { continue }
    if ($seenFingerprints.ContainsKey($finding.Fingerprint)) { continue }
    $seenIds[$finding.Id] = $true
    $seenFingerprints[$finding.Fingerprint] = $true
    [void]$uniqueFindings.Add($finding)
}

$prLabel = "none open"
if ($null -ne $pr) { $prLabel = "#$([int]$pr.number)" }
if ($uniqueFindings.Count -eq 0) {
    Write-Utf8NoBom -Path $ReportPath -Content "NO_ACTIONABLE_FINDINGS`n"
    Write-Host "Review sync complete: PR=$prLabel main=$mainSha actionable_findings=0 (NO_ACTIONABLE_FINDINGS)"
    exit 0
}

$report = Build-Report -Pr $pr -MainSha $mainSha -HeadShas $headShas -Findings $uniqueFindings
Write-Utf8NoBom -Path $ReportPath -Content $report
Write-Host "Review sync complete: PR=$prLabel main=$mainSha actionable_findings=$($uniqueFindings.Count) report=$ReportPath"
exit 0
