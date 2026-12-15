package store

import (
	"database/sql"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/go-sql-driver/mysql"
	"gorm.io/gorm"
)

func mysqlPool(c Config, conn connection) (*sql.DB, error) {
	cfg := mysql.NewConfig()
	cfg.User, cfg.Passwd, cfg.DBName = c.User, c.Password, c.Database
	cfg.Net, cfg.Addr = "tcp", conn.address
	cfg.DialFunc, cfg.TLS = conn.dial, conn.tls
	cfg.Timeout = 5 * time.Second
	cfg.Logger = &mysql.NopLogger{}
	cfg.MaxAllowedPacket = 0
	cfg.ClientFoundRows = true
	cfg.Params = map[string]string{"sql_mode": "'STRICT_ALL_TABLES,NO_ENGINE_SUBSTITUTION,ONLY_FULL_GROUP_BY,ERROR_FOR_DIVISION_BY_ZERO'"}
	connector, err := mysql.NewConnector(cfg)
	if err != nil {
		return nil, ErrInvalid
	}
	return sql.OpenDB(connector), nil
}

func mysqlPreflight(db *gorm.DB) error {
	var limits struct {
		Version string
		Packet  int64
	}
	if err := db.Raw("SELECT VERSION() AS version, @@max_allowed_packet AS packet").Scan(&limits).Error; err != nil {
		return err
	}
	return mysqlRequirements(limits.Version, limits.Packet)
}

func mysqlRequirements(version string, packet int64) error {
	base, _, _ := strings.Cut(version, "-")
	parts := strings.Split(base, ".")
	if len(parts) != 3 || strings.Contains(strings.ToLower(version), "mariadb") {
		return ErrMySQLVersion
	}
	var numbers [3]int
	for i, p := range parts {
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 {
			return ErrMySQLVersion
		}
		numbers[i] = n
	}
	if slices.Compare(numbers[:], []int{8, 0, 17}) < 0 {
		return ErrMySQLVersion
	}
	if packet < 32<<20 {
		return ErrPacket
	}
	return nil
}
