package store

import (
	"crypto/sha256"
	"encoding/hex"

	"gorm.io/gorm/schema"
)

type names struct{ schema.NamingStrategy }

func (n names) IndexName(table, column string) string {
	name := table + "_" + column
	if len(name) <= 63 {
		return name
	}
	sum := sha256.Sum256([]byte(name))
	return n.TablePrefix + hex.EncodeToString(sum[:16])
}

func models() []any {
	return []any{
		&PrivateUsage{},
		&Conversation{},
		&Rule{},
		&Skill{},
		&Quickstart{},
		&MCPServer{},
		&ChatDigest{},
		&UsageLedger{},
		&UsageHour{},
		&UsageGap{},
		&PriceCatalog{},
		&PriceSnapshot{},
		&PriceOverride{},
		&PriceSettings{},
		&BillingSync{},
		&BillingCost{},
		&Installation{},
	}
}

type RecordMeta struct {
	ID        ID    `gorm:"primaryKey;not null;index:,composite:visible,priority:5"`
	Version   int64 `gorm:"not null;check:version >= 1"`
	CreatedUS int64 `gorm:"column:created_at;not null"`
	UpdatedUS int64 `gorm:"column:updated_at;not null;index:,composite:visible,priority:4,sort:desc"`
}

type Record struct {
	OrgID    int64   `gorm:"primaryKey;not null;autoIncrement:false;index:,composite:visible,priority:1"`
	Scope    Label   `gorm:"not null;index:,composite:visible,priority:2;check:(scope='user' AND owner_sub <> '') OR (scope='org' AND owner_sub='')"`
	OwnerSub LongKey `gorm:"not null;index:,composite:visible,priority:3"`
	RecordMeta
}

type UsageDimensions struct {
	ProviderKind   string `gorm:"not null"`
	InstanceID     string `gorm:"not null"`
	RequestedModel string `gorm:"not null"`
	ReportedModel  string `gorm:"not null"`
	Wire           string `gorm:"not null"`
	Purpose        string `gorm:"not null"`
	Status         string `gorm:"not null"`
	Partial        bool   `gorm:"not null"`
	CostSource     string `gorm:"not null"`
}

type UsageMeasures struct {
	InputUncached *int64
	CacheRead     *int64
	CacheWrite    *int64
	Output        *int64
	Reasoning     *int64
	CostUSDMicro  *int64 `gorm:"column:cost_usd_micro"`
}

type Installation struct {
	ID       ID     `gorm:"primaryKey;not null"`
	Version  int64  `gorm:"not null"`
	KeyCheck []byte `gorm:"not null"`
}

func (Installation) TableName(n schema.Namer) string { return n.TableName("installation") }

type PrivateUsage struct {
	OrgID         int64   `gorm:"primaryKey;not null;autoIncrement:false"`
	OwnerSub      LongKey `gorm:"primaryKey;not null"`
	Conversations int64   `gorm:"not null"`
	Bytes         int64   `gorm:"not null"`
}

func (PrivateUsage) TableName(n schema.Namer) string { return n.TableName("private_usage") }

type Conversation struct {
	OrgID    int64   `gorm:"primaryKey;not null;autoIncrement:false;index:,composite:visible,priority:1;index:,composite:archive_expiry"`
	Scope    Label   `gorm:"not null;index:,composite:visible,priority:2;check:(scope='user' AND owner_sub <> '') OR (scope='org' AND owner_sub='')"`
	OwnerSub LongKey `gorm:"not null;index:,composite:visible,priority:3"`
	RecordMeta
	Title      string `gorm:"not null"`
	Mode       string `gorm:"not null"`
	Entries    string `gorm:"not null"`
	UsageID    string `gorm:"not null"`
	ArchivedMS int64  `gorm:"not null;default:0;index:,composite:archive_expiry"`
}

func (Conversation) TableName(n schema.Namer) string { return n.TableName("conversations") }

type Rule struct {
	Record
	Name    string `gorm:"not null"`
	Content string `gorm:"not null"`
	Enabled bool   `gorm:"not null"`
}

func (Rule) TableName(n schema.Namer) string { return n.TableName("rules") }

type Skill struct {
	OrgID    int64   `gorm:"primaryKey;not null;autoIncrement:false;index:,composite:visible,priority:1;uniqueIndex:,composite:skill_command"`
	Scope    Label   `gorm:"not null;index:,composite:visible,priority:2;check:(scope='user' AND owner_sub <> '') OR (scope='org' AND owner_sub='');uniqueIndex:,composite:skill_command"`
	OwnerSub LongKey `gorm:"not null;index:,composite:visible,priority:3;uniqueIndex:,composite:skill_command"`
	RecordMeta
	Name        Label  `gorm:"not null;uniqueIndex:,composite:skill_command"`
	Description string `gorm:"not null"`
	Content     string `gorm:"not null"`
	Enabled     bool   `gorm:"not null"`
}

func (Skill) TableName(n schema.Namer) string { return n.TableName("skills") }

type Quickstart struct {
	Record
	Title       string `gorm:"not null"`
	Description string `gorm:"not null"`
	Prompt      string `gorm:"not null"`
	Mode        string `gorm:"not null"`
}

func (Quickstart) TableName(n schema.Namer) string { return n.TableName("quickstarts") }

type MCPServer struct {
	Record
	Name      string `gorm:"not null"`
	URL       string `gorm:"not null"`
	Enabled   bool   `gorm:"not null"`
	Headers   string `gorm:"not null"`
	Approvals string `gorm:"not null"`
}

func (MCPServer) TableName(n schema.Namer) string { return n.TableName("mcp_servers") }

type ChatDigest struct {
	OrgID          int64   `gorm:"primaryKey;not null;autoIncrement:false;index:,composite:chat_digest_history"`
	OwnerSub       LongKey `gorm:"primaryKey;not null;index:,composite:chat_digest_history"`
	ConversationID ID      `gorm:"primaryKey;not null;index:,composite:chat_digest_history,priority:20"`
	DeletedMS      int64   `gorm:"not null;index:,composite:chat_digest_history,sort:desc"`
	Title          string  `gorm:"not null"`
	Digest         string  `gorm:"not null"`
	Provider       string  `gorm:"not null"`
	Model          string  `gorm:"not null"`
	UsageID        string  `gorm:"not null"`
}

func (ChatDigest) TableName(n schema.Namer) string { return n.TableName("chat_digest") }

type UsageLedger struct {
	OrgID          int64   `gorm:"primaryKey;not null;autoIncrement:false;index:,composite:usage_time;index:,composite:usage_chat"`
	RequestID      ID      `gorm:"primaryKey;not null;index:,composite:usage_time,priority:20"`
	OwnerSub       LongKey `gorm:"not null;index:,composite:usage_chat;check:owner_sub <> ''"`
	ConversationID Label   `gorm:"not null;index:,composite:usage_chat"`
	StartedMS      int64   `gorm:"not null;index:,composite:usage_time;index:,composite:usage_chat"`
	DurationMS     int64   `gorm:"not null"`
	UsageDimensions
	UsageMeasures
	UsageJSON    *string `gorm:"check:octet_length(usage_json) <= 16384"`
	ReportedCost *string
}

func (UsageLedger) TableName(n schema.Namer) string { return n.TableName("usage_ledger") }

type UsageHour struct {
	OrgID          int64   `gorm:"primaryKey;not null;autoIncrement:false;index:,composite:usage_hour_chat"`
	OwnerSub       LongKey `gorm:"not null;index:,composite:usage_hour_chat;check:owner_sub <> ''"`
	ConversationID Label   `gorm:"not null;index:,composite:usage_hour_chat"`
	HourMS         int64   `gorm:"primaryKey;not null;autoIncrement:false;index:,composite:usage_hour_chat;check:hour_ms % 3600000 = 0"`
	DimsKey        Label   `gorm:"primaryKey;not null"`
	UsageDimensions
	UsageMeasures
	Requests   int64 `gorm:"not null"`
	NInput     int64 `gorm:"not null"`
	NRead      int64 `gorm:"not null"`
	NWrite     int64 `gorm:"not null"`
	NOutput    int64 `gorm:"not null"`
	NReasoning int64 `gorm:"not null"`
	NCost      int64 `gorm:"not null"`
}

func (UsageHour) TableName(n schema.Namer) string { return n.TableName("usage_hour") }

type UsageGap struct {
	OrgID     int64 `gorm:"primaryKey;not null;autoIncrement:false"`
	StartedMS int64 `gorm:"primaryKey;not null;autoIncrement:false"`
	EndedMS   int64 `gorm:"not null"`
}

func (UsageGap) TableName(n schema.Namer) string { return n.TableName("usage_gap") }

type PriceCatalog struct {
	InstallationID ID     `gorm:"primaryKey;not null"`
	FetchedMS      int64  `gorm:"not null"`
	ExpiresMS      int64  `gorm:"not null"`
	ETag           string `gorm:"not null;column:etag"`
	Modified       string `gorm:"not null"`
	Payload        string `gorm:"not null"`
}

func (PriceCatalog) TableName(n schema.Namer) string { return n.TableName("price_catalog") }

type PriceSnapshot struct {
	InstallationID ID     `gorm:"primaryKey;not null"`
	DayMS          int64  `gorm:"primaryKey;not null;autoIncrement:false;check:day_ms % 86400000 = 0"`
	Payload        string `gorm:"not null"`
}

func (PriceSnapshot) TableName(n schema.Namer) string { return n.TableName("price_snapshot") }

type PriceOverride struct {
	OrgID       int64   `gorm:"primaryKey;not null;autoIncrement:false"`
	Provider    Label   `gorm:"primaryKey;not null"`
	Model       LongKey `gorm:"primaryKey;not null"`
	Rates       string  `gorm:"not null"`
	AppliesFrom string  `gorm:"not null;default:1970-01-01"`
}

func (PriceOverride) TableName(n schema.Namer) string { return n.TableName("price_override") }

type PriceSettings struct {
	OrgID   int64 `gorm:"primaryKey;not null;autoIncrement:false"`
	Enabled bool  `gorm:"not null"`
}

func (PriceSettings) TableName(n schema.Namer) string { return n.TableName("price_settings") }

type BillingSync struct {
	OrgID       int64  `gorm:"primaryKey;not null;autoIncrement:false"`
	Provider    Label  `gorm:"primaryKey;not null"`
	ScopeID     string `gorm:"not null"`
	Revision    int64  `gorm:"not null"`
	NextMS      int64  `gorm:"not null"`
	CheckedMS   int64  `gorm:"not null"`
	RefreshedMS int64  `gorm:"not null"`
	Status      string `gorm:"not null"`
}

func (BillingSync) TableName(n schema.Namer) string { return n.TableName("billing_sync") }

type BillingCost struct {
	OrgID       int64  `gorm:"primaryKey;not null;autoIncrement:false"`
	Provider    Label  `gorm:"primaryKey;not null"`
	DayMS       int64  `gorm:"primaryKey;not null;autoIncrement:false"`
	DimsKey     Label  `gorm:"primaryKey;not null"`
	Model       string `gorm:"not null"`
	KeyID       string `gorm:"not null"`
	WorkspaceID string `gorm:"not null"`
	Tier        string `gorm:"not null"`
	CostType    string `gorm:"not null"`
	TokenType   string `gorm:"not null"`
	Amount      int64  `gorm:"not null"`
	ListAmount  int64  `gorm:"not null"`
}

func (BillingCost) TableName(n schema.Namer) string { return n.TableName("billing_cost") }
